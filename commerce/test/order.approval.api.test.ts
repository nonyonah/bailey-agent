/**
 * The person's passkey over an order comes before any card is charged.
 *
 * A card order opens an approval link bound to the person, the order and its
 * exact terms. pay-vault and pay-card refuse an order with no approval and
 * answer that link; once the approval is recorded the card pays as before.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteTerms } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { orderApproveLink, readOrderApproveLink } from '../src/api/limitslink.ts';
import type { CardVault } from '../src/payments/vault.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const userSalt = 'o'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000000';

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('300000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

let db: Store;
let directory: string;
let developerId: string;
let apiKey: string;
let server: ReturnType<typeof createApiServer>;
let base: string;
let prepared = 0;

function termsFor(paymentMethod: string): QuoteTerms {
  const now = Date.now();
  return {
    merchant: 'chowdeck',
    itemId: 'chowdeck:item-1',
    title: 'Generic Notebook A5',
    quantity: 1,
    unitPrice: naira('6700.00'),
    subtotal: naira('6700.00'),
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total: naira('6700.00'),
    totalIsFinal: true,
    paymentMethod,
    mode: 'handoff',
    delivery: { summary: '12 Adeola Odeku, Lagos', targetHash: 'h'.repeat(32) },
    createdAt: now,
    expiresAt: now + 15 * 60 * 1000,
  };
}

const adapter: MerchantAdapter = {
  id: 'chowdeck',
  modes: ['handoff', 'browser'],
  rails: ['card_vault'],
  allowlist: ['www.chowdeck.com'],
  search: async () => ({ items: [], cached: false }) as never,
  item: async () => ({}) as never,
  quote: async () => ({}) as never,
  startOrder: async () => ({ merchantOrderId: 'store_order_1', url: 'https://www.chowdeck.com/orders/store_order_1' }),
  getStatus: async () => null,
  payByCard: async () => ({
    kind: 'paid',
    transactionId: 'card_1',
    injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
  }),
};

const vault: CardVault = {
  id: 'agentcard',
  enabled: true,
  merchantCheck: async () => 'supported',
  prepare: async () => {
    prepared += 1;
    return { transactionId: 'card_1', nextAction: 'payment_ready' };
  },
  placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', injectionRef: 'card_1' }),
  status: async () => 'paid',
};

async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function orderFor(paymentMethod: string, key: string): Promise<{ orderId: string; approvalUrl: string }> {
  const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
  await db.rememberQuote(developerId, quoteId, termsFor(paymentMethod));
  const created = await call('/v1/orders', {
    quote_id: quoteId,
    idempotency_key: key,
    max_spend: { amount: '7000.00', currency: 'NGN' },
    user_ref: USER_REF,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { orderId: String(created.body.order_id), approvalUrl: String(created.body.approval_url) };
}

async function approve(orderId: string): Promise<void> {
  const stored = await db.order(developerId, orderId);
  await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'pk_test', verifiedAt: Date.now(), termsHash: stored.termsHash },
  });
}

describe('the order passkey approval gate', () => {
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-order-approval-'));
    db = new Store(path.join(directory, 'approval.db'));
    const developer = await db.registerDeveloper({ name: 'Approval', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(adapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('opens a signed approval link on a card order and refuses the card until it is approved', async () => {
    const quoteId = 'qte_cardgate00000000000001';
    await db.rememberQuote(developerId, quoteId, termsFor('vaulted_card'));
    const created = await call('/v1/orders', {
      quote_id: quoteId,
      idempotency_key: 'card-gate-1',
      max_spend: { amount: '7000.00', currency: 'NGN' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.approved, false);
    assert.match(String(created.body.approval_url), /\/approve\?order=ord_[0-9a-f]{24}&/);
    assert.equal(typeof created.body.approval_expires_at, 'string');
    assert.match(String(created.body.next_step), /approval link/i);
    assert.match(String(created.body.next_step), /pay-vault/);
    const orderId = String(created.body.order_id);
    const link = new URL(String(created.body.approval_url));
    assert.equal(link.searchParams.get('order'), orderId);
    const stored = await db.order(developerId, orderId);

    // The approval link lives for a day, so the quote's terms are held that long:
    // the quote's own ninety seconds run out long before the person approves.
    const held = await db.quoteForOrder(developerId, quoteId);
    assert.ok(held !== null);
    assert.ok(held.expiresAt > Date.now() + 20 * 60 * 60 * 1000, 'the quote is held for the approval link');
    assert.equal((await db.quote(developerId, quoteId, Date.now() + 120_000)).title, 'Generic Notebook A5');

    // The link is signed over the person, the order and the order's own terms.
    const params = Object.fromEntries(link.searchParams);
    assert.equal(readOrderApproveLink({
      secret: approvalSecret,
      userRefHash: String(params.u),
      orderId,
      until: String(params.until),
      sig: String(params.sig),
      termsHash: stored.termsHash,
    }).ok, true);
    assert.equal(readOrderApproveLink({
      secret: approvalSecret,
      userRefHash: String(params.u),
      orderId,
      until: String(params.until),
      sig: String(params.sig),
      termsHash: 'another-terms-hash',
    }).ok, false, 'a changed order closes the link');

    const page = await fetch(`${base}/approve/order/data${link.search}`);
    const pageBody = (await page.json()) as Record<string, any>;
    assert.equal(page.status, 200, JSON.stringify(pageBody));
    assert.equal(pageBody.order.order_id, orderId);
    assert.equal(pageBody.order.merchant, 'chowdeck');
    assert.equal(pageBody.order.title, 'Generic Notebook A5');
    assert.equal(pageBody.order.total.amount, '6700.00');
    assert.equal(pageBody.order.total.currency, 'NGN');
    assert.equal(pageBody.order.approved, false);
    assert.equal(pageBody.enrolled, false, 'no passkey is enrolled yet');
    assert.match(String(pageBody.delivery), /Adeola Odeku/);

    const forged = new URL(String(created.body.approval_url));
    forged.searchParams.set('sig', '0'.repeat(40));
    assert.equal((await fetch(`${base}/approve/order/data${forged.search}`)).status, 410);
    const otherPerson = new URL(String(created.body.approval_url));
    otherPerson.searchParams.set('u', `u_${'b'.repeat(22)}`);
    assert.equal((await fetch(`${base}/approve/order/data${otherPerson.search}`)).status, 410);

    // The order link is not the passkey link: it cannot enrol a passkey.
    const asked = await call('/approve/order/passkey/options', { kind: 'register', ...params });
    assert.equal(asked.status, 403, JSON.stringify(asked.body));
    assert.equal(asked.body.error, 'forbidden');
    assert.match(String(asked.body.message), /passkey link/i);

    // The card is refused with the same approval link, and nothing is charged.
    const refusedVault = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(refusedVault.status, 409, JSON.stringify(refusedVault.body));
    assert.equal(refusedVault.body.error, 'approval_required');
    assert.match(String(refusedVault.body.approval_url), new RegExp(`/approve\\?order=${orderId}&`));
    assert.equal(prepared, 0, 'nothing was charged before the approval');
    const refusedCard = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(refusedCard.status, 409, JSON.stringify(refusedCard.body));
    assert.equal(refusedCard.body.error, 'approval_required');
    assert.match(String(refusedCard.body.approval_url), /\/approve\?order=/);
    const read = await call(`/v1/orders/${orderId}`);
    assert.match(String(read.body.approval_url), /\/approve\?order=/);

    // Once the approval is recorded the vault card pays the order.
    await approve(orderId);
    const approvedPage = await fetch(`${base}/approve/order/data${link.search}`);
    assert.equal(((await approvedPage.json()) as Record<string, any>).order.approved, true);
    // A second verify answers "already approved" only because the order carries one.
    const already = await call('/approve/order/passkey/verify', {
      kind: 'approve',
      challenge_id: 'chl_any',
      response: { id: 'x', rawId: 'x', response: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }, type: 'public-key', clientExtensionResults: {} },
      ...params,
    });
    assert.equal(already.status, 200, JSON.stringify(already.body));
    assert.equal(already.body.approved, true);
    assert.equal(already.body.already, true);
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid');
    assert.equal(paid.body.merchant_order_ref, 'store_order_1');
    assert.equal((await db.order(developerId, orderId)).status, 'placed');
  });

  it('answers the approval link after the quote would have expired, and refuses approval on a closed order', async () => {
    const quoteId = 'qte_cardgate00000000000002';
    await db.rememberQuote(developerId, quoteId, termsFor('vaulted_card'));
    const created = await call('/v1/orders', {
      quote_id: quoteId,
      idempotency_key: 'card-gate-3',
      max_spend: { amount: '7000.00', currency: 'NGN' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orderId = String(created.body.order_id);
    // The quote's ninety seconds pass while the person reads the link.
    await db.rememberQuote(developerId, quoteId, { ...termsFor('vaulted_card'), expiresAt: Date.now() - 1_000 });
    const refused = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    assert.match(String(refused.body.approval_url), /\/approve\?order=/);
    const waiting = await db.order(developerId, orderId);
    assert.equal(waiting.status, 'awaiting_user', 'the order is not failed for an expired quote while it waits on its approval link');

    // A failed order cannot be approved: verify refuses before any ceremony runs.
    const link = new URL(String(created.body.approval_url));
    const params = Object.fromEntries(link.searchParams);
    await db.recordEvent(developerId, orderId, { type: 'failed', actor: 'system' });
    const closed = await call('/approve/order/passkey/verify', {
      kind: 'approve',
      challenge_id: 'chl_whatever',
      response: { id: 'x', rawId: 'x', response: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }, type: 'public-key', clientExtensionResults: {} },
      ...params,
    });
    assert.equal(closed.status, 409, JSON.stringify(closed.body));
    assert.equal(closed.body.error, 'conflict');
    assert.match(String(closed.body.message), /failed/);
    const order = await db.order(developerId, orderId);
    assert.equal(order.approval, null, 'no approval was recorded on the failed order');
  });

  it('pays a card order with pay-card once the approval is recorded', async () => {
    const { orderId } = await orderFor('vaulted_card', 'card-gate-2');
    const refused = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    await approve(orderId);
    const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let read = started;
    for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      read = await call(`/v1/orders/${orderId}/pay-card`);
    }
    assert.equal(read.body.status, 'paid');
    assert.equal((await db.order(developerId, orderId)).status, 'paid');
  });

  it('mints a link that names the order and the person', () => {
    const minted = orderApproveLink({
      secret: approvalSecret,
      origin: 'https://bailey.example',
      userRefHash: `u_${'a'.repeat(22)}`,
      orderId: `ord_${'0'.repeat(24)}`,
      termsHash: 't'.repeat(32),
      now: 1_000_000,
      ttlSeconds: 60,
    });
    assert.match(minted.url, /^https:\/\/bailey\.example\/approve\?order=ord_000000000000000000000000&/);
    const parsed = new URL(minted.url);
    assert.equal(readOrderApproveLink({
      secret: approvalSecret,
      userRefHash: parsed.searchParams.get('u'),
      orderId: parsed.searchParams.get('order'),
      until: parsed.searchParams.get('until'),
      sig: parsed.searchParams.get('sig'),
      termsHash: 't'.repeat(32),
      now: 1_000_000,
    }).ok, true);
    assert.equal(readOrderApproveLink({
      secret: approvalSecret,
      userRefHash: parsed.searchParams.get('u'),
      orderId: parsed.searchParams.get('order'),
      until: parsed.searchParams.get('until'),
      sig: parsed.searchParams.get('sig'),
      termsHash: 't'.repeat(32),
      now: 1_000_000 + 61_000,
    }).ok, false, 'an expired link is refused');
  });
});
