/**
 * One public base URL drives every link a person opens and the passkey's own
 * domain: the approval link, the passkey's rpID and expected origin, the card
 * page and its passkey, and the health check that reports them. A card order
 * awaiting the person's passkey says so — cinema orders included — and a card
 * is only ready to pay once the passkey exists.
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
import type { CardVault } from '../src/payments/vault.ts';
import type { CrossmintVault } from '../src/payments/crossmint.ts';
import { registerPasskey, signInWithPasskey } from './webauthn.ts';

const PUBLIC_ORIGIN = 'https://bailey.riftlabs.xyz';
const PUBLIC_HOST = 'bailey.riftlabs.xyz';
const userSalt = 'p'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000000';
const ORDER_REF = 'photon:+2348000000002';
const CARD_REF = 'photon:+2348000000001';
const naira = (value: string) => parseMoney(value, 'NGN');

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('300000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

function termsFor(paymentMethod: string): QuoteTerms {
  const now = Date.now();
  return {
    merchant: 'cinema',
    itemId: 'cinema:viva:enugu',
    title: 'Viva Enugu. The Angry Birds Movie 3. 2026-12-26 12:05. 2 Ticket at 10000.00; no food',
    quantity: 2,
    unitPrice: naira('10000.00'),
    subtotal: naira('20000.00'),
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total: naira('20000.00'),
    totalIsFinal: false,
    paymentMethod,
    mode: 'handoff',
    delivery: { summary: 'Ada Okonkwo', targetHash: 'h'.repeat(43) },
    createdAt: now,
    expiresAt: now + 15 * 60 * 1000,
  };
}

let db: Store;
let directory: string;
let developerId: string;
let apiKey: string;
let server: ReturnType<typeof createApiServer>;
let base: string;
let prepared = 0;
const registeredCards: Array<{ userRefHash: string; paymentMethodId: string; email: string; countryCode: string }> = [];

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

const cinemaAdapter: MerchantAdapter = {
  id: 'cinema',
  modes: ['handoff'],
  rails: ['card_vault', 'bank_transfer'],
  allowlist: ['web.vivacinemas.com'],
  selfPays: true,
  search: async () => ({ items: [], cached: false }) as never,
  item: async () => ({}) as never,
  quote: async () => ({}) as never,
  startOrder: async () => ({ merchantOrderId: 'bk_1' }),
  getStatus: async () => null,
  payByCard: async () => ({
    kind: 'paid',
    transactionId: 'card_1',
    injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
    merchantOrderRef: 'bk_1',
    statusUrl: 'https://checkout.nomba.com/pay/abc12345',
  }),
};

const crossmintVaultStub = {
  id: 'crossmint' as const,
  enabled: true,
  clientKey: 'ck_test_123',
  userToken: async (userRefHash: string) => `jwt_${userRefHash}`,
  readIntent: async (userRefHash: string, orderIntentId: string) => ({ orderIntentId, status: 'active', amount: { total: '20000.00', currency: 'NGN' } }),
  prepare: async () => ({ transactionId: 'oi_1', nextAction: 'payment_ready' }),
  merchantCheck: async () => 'supported',
  placeholder: async () => {
    throw new Error('not used in this test');
  },
  status: async () => 'pending',
  listPaymentMethods: async () => [{ paymentMethodId: 'pm_abc123', brand: null, last4: null, expMonth: null, expYear: null }],
  registerPaymentMethod: async (userRefHash: string, paymentMethodId: string, details: { email: string; countryCode: string }) => {
    registeredCards.push({ userRefHash, paymentMethodId, email: details.email, countryCode: details.countryCode });
  },
} as unknown as CrossmintVault;

const crossmintAdapter: MerchantAdapter & { vault: CardVault } = {
  id: 'crossmint',
  modes: ['handoff'],
  rails: ['card_vault'],
  allowlist: [],
  search: async () => ({ items: [], cached: false }),
  item: async () => ({}) as never,
  quote: async () => ({}) as never,
  startOrder: async () => ({ merchantOrderId: 'cm_1', url: 'https://shop.example/order/1' }),
  getStatus: async () => null,
  vault: crossmintVaultStub,
};

async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function cinemaOrder(paymentMethod: string, key: string, userRef: string): Promise<Record<string, any>> {
  const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
  await db.rememberQuote(developerId, quoteId, termsFor(paymentMethod));
  const created = await call('/v1/orders', {
    quote_id: quoteId,
    idempotency_key: key,
    max_spend: { amount: '25000.00', currency: 'NGN' },
    user_ref: userRef,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

function linkParams(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams);
}

describe('one public base URL for approval links, passkey domain and card page', () => {
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-passkey-public-'));
    db = new Store(path.join(directory, 'public.db'));
    const developer = await db.registerDeveloper({ name: 'Passkey public', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(cinemaAdapter);
    registry.register(crossmintAdapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: PUBLIC_ORIGIN,
      publicUrl: PUBLIC_ORIGIN,
      caps: () => caps,
      vault,
      // The passkey page's own routes sit with the stocks routes; this test
      // only uses the passkey link and its ceremonies.
      stocks: {} as never,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('reports the cinema card order as waiting for approval and never builds a link from the request host', async () => {
    const created = await cinemaOrder('card', 'cinema-card-public', USER_REF);
    assert.equal(created.approval_required, true, 'a cinema card order waits on the passkey too');
    const link = new URL(String(created.approval_url));
    assert.equal(link.origin, PUBLIC_ORIGIN, 'the approval link is built from PUBLIC_BASE_URL, not the host the call arrived on');
    assert.equal(link.host, PUBLIC_HOST);
    assert.equal(link.pathname, '/approve');
    assert.equal(link.searchParams.get('order'), created.order_id);

    const read = await call(`/v1/orders/${created.order_id}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.approval_required, true);
    assert.equal(new URL(String(read.body.approval_url)).host, PUBLIC_HOST);

    // The card cannot be charged before the approval, and the refusal carries the
    // same public link rather than one on the internal host.
    const refused = await call(`/v1/orders/${created.order_id}/pay-card`, { user_ref: USER_REF });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    assert.equal(new URL(String(refused.body.approval_url)).host, PUBLIC_HOST);
    assert.equal(prepared, 0, 'nothing was charged before the approval');

    const health = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
    assert.equal(health.review_base, PUBLIC_HOST);
    assert.equal(health.passkey_rp_id, PUBLIC_HOST);

    // A cinema bank transfer is not a card order: no approval page of ours opens.
    const account = await cinemaOrder('account', 'cinema-account-public', USER_REF);
    assert.equal(account.approval_required, false);
    assert.equal(account.approval_url, undefined);
  });

  it('refuses a passkey sign-in when none exists, enrols only from the passkey link, then approves and pays the order', async () => {
    const created = await cinemaOrder('card', 'cinema-card-register', ORDER_REF);
    const orderId = String(created.order_id);
    const params = linkParams(String(created.approval_url));

    // Signing in with a passkey nobody created fails with a clear reason.
    const signIn = await call('/approve/order/passkey/options', { kind: 'approve', ...params });
    assert.equal(signIn.status, 409, JSON.stringify(signIn.body));
    assert.equal(signIn.body.error, 'approval_required');
    assert.match(String(signIn.body.message), /no passkey yet/i);
    assert.match(String(signIn.body.message), /create your passkey/i);

    // The order link is not the passkey link: it cannot enrol the first passkey.
    const byOrder = await call('/approve/order/passkey/options', { kind: 'register', ...params });
    assert.equal(byOrder.status, 403, JSON.stringify(byOrder.body));
    assert.equal(byOrder.body.error, 'forbidden');
    assert.match(String(byOrder.body.message), /passkey link/i);

    // First use: the passkey link creates the passkey on the public domain.
    const link = await call(`/v1/passkeys/link?user_ref=${encodeURIComponent(ORDER_REF)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const passkeyParams = linkParams(String(link.body.url));
    const asked = await call('/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const options = asked.body.options as { challenge: string; rp: { id: string; name: string } };
    assert.equal(options.rp.id, PUBLIC_HOST, 'the passkey rpID comes from PUBLIC_BASE_URL');
    const made = registerPasskey({ challenge: options.challenge, origin: PUBLIC_ORIGIN, rpID: PUBLIC_HOST });
    const verified = await call('/approve/passkey/verify', {
      kind: 'register',
      challenge_id: asked.body.challengeId,
      response: made.response,
      ...passkeyParams,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    assert.equal(verified.body.enrolled, true);

    const page = await fetch(`${base}/approve/order/data${new URL(String(created.approval_url)).search}`);
    const pageBody = (await page.json()) as Record<string, any>;
    assert.equal(page.status, 200, JSON.stringify(pageBody));
    assert.equal(pageBody.enrolled, true, 'the new passkey is recorded against the person');
    assert.equal(typeof pageBody.enrolled_at, 'number');

    // The order link can never register a passkey, and a fresh passkey link is
    // refused too once the person already has one on this address.
    const again = await call('/approve/order/passkey/options', { kind: 'register', ...params });
    assert.equal(again.status, 403, JSON.stringify(again.body));
    assert.equal(again.body.error, 'forbidden');
    const freshLink = linkParams(String((await call(`/v1/passkeys/link?user_ref=${encodeURIComponent(ORDER_REF)}`)).body.url));
    const second = await call('/approve/passkey/options', { kind: 'register', ...freshLink });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error, 'conflict');

    // Now the person can approve this exact order with the passkey they just made.
    const approveOptions = await call('/approve/order/passkey/options', { kind: 'approve', ...params });
    assert.equal(approveOptions.status, 200, JSON.stringify(approveOptions.body));
    const approveChallenge = approveOptions.body.options as { challenge: string; rpId: string };
    assert.equal(approveChallenge.rpId, PUBLIC_HOST, 'the expected passkey domain comes from PUBLIC_BASE_URL');
    const assertion = signInWithPasskey({
      challenge: approveChallenge.challenge,
      origin: PUBLIC_ORIGIN,
      rpID: PUBLIC_HOST,
      passkey: made.passkey,
    });
    const approved = await call('/approve/order/passkey/verify', {
      kind: 'approve',
      challenge_id: approveOptions.body.challengeId,
      response: assertion,
      ...params,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approved, true);

    const after = await call(`/v1/orders/${orderId}`);
    assert.equal(after.body.approved, true);
    assert.equal(after.body.approval_required, false);
    assert.equal(after.body.approval_url, undefined);

    // With the approval recorded, the card pays the cinema order.
    const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: ORDER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let read = started;
    for (let attempt = 0; attempt < 60 && read.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      read = await call(`/v1/orders/${orderId}/pay-card`);
    }
    assert.equal(read.body.status, 'paid', JSON.stringify(read.body));
    assert.equal((await db.order(developerId, orderId)).status, 'placed');
  });

  it('will not create a passkey on the card page, and marks the card ready only once the passkey exists from the passkey link', async () => {
    const card = await call(`/v1/vault/card?user_ref=${encodeURIComponent(CARD_REF)}`);
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.linked, false);
    assert.equal(card.body.passkey_enrolled, false);
    assert.equal(card.body.ready, false);
    const page = new URL(String(card.body.page_url));
    assert.equal(page.origin, PUBLIC_ORIGIN, 'the card page link is built from PUBLIC_BASE_URL');
    assert.equal(page.pathname, '/crossmint/card');
    const params = linkParams(page.toString());

    const session = await fetch(`${base}/crossmint/session?${page.searchParams.toString()}`);
    const sessionBody = (await session.json()) as Record<string, any>;
    assert.equal(session.status, 200, JSON.stringify(sessionBody));
    assert.equal(sessionBody.enrolled, false, 'the card page knows there is no passkey yet');
    assert.equal(String(sessionBody.jwks_url).startsWith(`${PUBLIC_ORIGIN}/`), true);

    // A card cannot be filed while the person has no passkey.
    const refused = await call('/crossmint/cards', {
      ...params,
      payment_method_id: 'pm_abc123',
      email: 'ada@example.com',
      country_code: 'NG',
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    assert.equal(refused.body.next_action, 'create_passkey');
    assert.match(String(refused.body.message), /passkey/i);
    assert.equal(registeredCards.length, 0, 'nothing was registered with the vault');

    // The card link is not the passkey link: the card page cannot enrol a passkey.
    const asked = await call('/crossmint/passkey/options', params);
    assert.equal(asked.status, 403, JSON.stringify(asked.body));
    assert.equal(asked.body.error, 'forbidden');
    assert.match(String(asked.body.message), /passkey link/i);

    // The passkey link creates the passkey on the public domain.
    const passkeyLink = await call(`/v1/passkeys/link?user_ref=${encodeURIComponent(CARD_REF)}`);
    assert.equal(passkeyLink.status, 200, JSON.stringify(passkeyLink.body));
    const passkeyParams = linkParams(String(passkeyLink.body.url));
    const passkeyAsked = await call('/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(passkeyAsked.status, 200, JSON.stringify(passkeyAsked.body));
    const options = passkeyAsked.body.options as { challenge: string; rp: { id: string } };
    assert.equal(options.rp.id, PUBLIC_HOST);
    const made = registerPasskey({ challenge: options.challenge, origin: PUBLIC_ORIGIN, rpID: PUBLIC_HOST });
    const verified = await call('/approve/passkey/verify', {
      kind: 'register',
      ...passkeyParams,
      challenge_id: passkeyAsked.body.challengeId,
      response: made.response,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    assert.equal(verified.body.enrolled, true);

    const enrolledSession = await fetch(`${base}/crossmint/session?${page.searchParams.toString()}`);
    assert.equal(((await enrolledSession.json()) as Record<string, any>).enrolled, true);

    // Now the card is registered and saved, and only now is it ready to pay.
    const filed = await call('/crossmint/cards', {
      ...params,
      payment_method_id: 'pm_abc123',
      email: 'ada@example.com',
      country_code: 'NG',
    });
    assert.equal(filed.status, 200, JSON.stringify(filed.body));
    assert.equal(filed.body.linked, true);
    assert.equal(registeredCards.length, 1);
    assert.equal(registeredCards[0]?.paymentMethodId, 'pm_abc123');
    assert.equal(registeredCards[0]?.email, 'ada@example.com');
    assert.equal(registeredCards[0]?.countryCode, 'NG');

    const ready = await call(`/v1/vault/card?user_ref=${encodeURIComponent(CARD_REF)}`);
    assert.equal(ready.body.linked, true);
    assert.equal(ready.body.passkey_enrolled, true);
    assert.equal(ready.body.ready, true);

    // Asking to register again answers that the passkey already exists.
    const already = await call('/crossmint/passkey/options', params);
    assert.equal(already.status, 200, JSON.stringify(already.body));
    assert.equal(already.body.enrolled, true);
    assert.equal(already.body.already, true);
  });
});

describe('a deployment without PUBLIC_BASE_URL still links to the public base', () => {
  it('builds the approval link from the review base, never the host the call arrived on', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'commerce-origin-'));
    const store = new Store(path.join(dir, 'origin.db'));
    const developer = await store.registerDeveloper({ name: 'Origin', testMode: true });
    const registry = new AdapterRegistry();
    registry.register(cinemaAdapter);
    const reviewOnly = createApiServer({
      store,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://bailey.riftlabs.xyz/approve',
      caps: () => caps,
      vault,
    });
    await new Promise<void>((resolve) => reviewOnly.listen(0, '127.0.0.1', resolve));
    const port = (reviewOnly.address() as { port: number }).port;
    try {
      const quoteId = `qte_${'origin'.padEnd(24, '0')}`;
      await store.rememberQuote(developer.id, quoteId, termsFor('card'));
      const response = await fetch(`http://127.0.0.1:${port}/v1/orders`, {
        method: 'POST',
        headers: { 'x-api-key': developer.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ quote_id: quoteId, idempotency_key: 'origin-1', max_spend: { amount: '20000.00', currency: 'NGN' }, user_ref: USER_REF }),
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 201, JSON.stringify(body));
      const link = new URL(String(body.approval_url));
      assert.equal(link.origin, PUBLIC_ORIGIN, 'the link uses the review base, not the loopback host the call arrived on');
      assert.equal(link.host, PUBLIC_HOST);
      const read = await fetch(`http://127.0.0.1:${port}/v1/orders/${body.order_id}`, { headers: { 'x-api-key': developer.apiKey } });
      const readBody = (await read.json()) as Record<string, any>;
      assert.equal(new URL(String(readBody.approval_url)).host, PUBLIC_HOST, 'the status read answers the same host as the buy');
    } finally {
      await new Promise<void>((resolve) => reviewOnly.close(() => resolve()));
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
