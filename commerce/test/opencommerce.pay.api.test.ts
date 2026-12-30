/**
 * Paying an opencommerce order with the card in the vault.
 *
 * opencommerce has no store page for a browser to drive: confirming the order is
 * the payment step, and Agentcard answers with the placed order or its own
 * approval link. This holds the API to that — no browser and no stored vault
 * session are needed, the link is handed back as it came, and the order is
 * recorded as paid once the vault pays.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { OpencommerceClient } from '../src/merchants/opencommerce/client.ts';
import { OpencommerceAdapter } from '../src/merchants/opencommerce/adapter.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const SALT = 'opencommerce-pay-salt-0123456789ab';

const ADDRESS = {
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
};

const CATALOG = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  store: { id: 'amazon', name: 'Amazon' },
  items: [
    {
      id: 'https://www.amazon.com/dp/B00NTCH52W',
      ref: 'p_0a02f4ebb745',
      name: 'Amazon Basics 20-Pack AA Alkaline Batteries',
      priceCents: 999,
      currency: 'usd',
      url: 'https://www.amazon.com/dp/B00NTCH52W',
      store: { id: 'amazon', name: 'Amazon', domain: 'amazon.com' },
    },
  ],
};

const CART = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  store: { id: 'amazon', name: 'Amazon' },
  currency: 'usd',
  items: [
    {
      name: 'Amazon Basics 20-Pack AA Alkaline Batteries',
      qty: 2,
      priceCents: 999,
      lineTotalCents: 1998,
      product_id: 'https://www.amazon.com/dp/B00NTCH52W',
      ref: 'p_0a02f4ebb745',
      url: 'https://www.amazon.com/dp/B00NTCH52W',
      line_id: 'line_1',
    },
  ],
  subtotalCents: 1998,
  serviceFeesCents: 50,
  totalCents: 2048,
  totalIsEstimate: true,
};

const OTHER_CART = {
  ...CART,
  items: [{ ...CART.items[0], name: 'Duracell Coppertop AA Batteries, 6 Count', ref: 'p_second', qty: 2, priceCents: 1572, lineTotalCents: 3144 }],
  subtotalCents: 3144,
  totalCents: 3194,
};

let agentcard: Server;
let agentcardBase: string;
/** Every /buy body, so what was asked can be asserted. */
let asked: Array<Record<string, unknown>> = [];
/** What the next /buy answers, in order. */
let script: Array<Record<string, unknown>> = [];
/** What /buy answers once the script is empty. */
let answer: Record<string, unknown> = {};
/** What GET /api/v2/kyc answers, and which shopper it was asked for. */
let kyc: Record<string, unknown> = {};
let kycAsked: string[] = [];

let api: { base: string; key: string; close(): Promise<void> };
let apiStore: Store;
let developer: { id: string; apiKey: string };

before(async () => {
  agentcard = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (url.pathname === '/api/v2/oauth/token') return send(200, { access_token: 'tok_1', expires_in: 3600 });
      if (url.pathname === '/buy') {
        asked.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        return send(200, script.length > 0 ? (script.shift() as Record<string, unknown>) : answer);
      }
      if (url.pathname === '/api/v2/kyc') {
        kycAsked.push(url.searchParams.get('user_id') ?? '');
        return send(200, kyc);
      }
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise<void>((resolve) => agentcard.listen(0, '127.0.0.1', resolve));
  agentcardBase = `http://127.0.0.1:${(agentcard.address() as AddressInfo).port}`;

  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-ocpay-'));
  apiStore = new Store(path.join(directory, 'ocpay.db'));
  developer = await apiStore.registerDeveloper({ name: 'opencommerce pay', testMode: true });
  const registry = new AdapterRegistry();
  registry.register(new OpencommerceAdapter({
    client: new OpencommerceClient({ clientId: 'id', clientSecret: 'secret', baseUrl: agentcardBase }),
  }));
  // No browser and no vault checkout rail: opencommerce pays through its own API.
  const server = createApiServer({
    store: apiStore,
    registry,
    userSalt: SALT,
    approvalSecret: 'b'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: naira('50000.00'), daily: naira('1000000.00'), weekly: naira('5000000.00'), monthly: naira('10000000.00') }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await apiStore.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
  await new Promise<void>((resolve) => agentcard.close(() => resolve()));
});

async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${api.base}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** A search, a quote and an order: the three calls before the card step. */
async function orderFor(userRef: string, key: string): Promise<{ orderId: string; quoteId: string }> {
  asked = [];
  script = [];
  answer = { status: 'needs_input', reply: 'Here is one.', conversation_id: 'conv_1', catalog: CATALOG, cart: null, carts: [] };
  const found = await call('/v1/search', { query: 'AA batteries', merchant: 'opencommerce', city: 'Lagos', user_ref: userRef });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const itemId = String(found.body.items[0].id);

  answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
  const quoted = await call('/v1/quote', {
    item_id: itemId,
    quantity: 2,
    delivery: { type: 'address', address: ADDRESS },
    user_ref: userRef,
  });
  assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
  assert.equal(quoted.body.payment_method, 'vaulted_card');
  assert.equal(quoted.body.mode, 'handoff');

  const created = await call('/v1/orders', {
    quote_id: quoted.body.quote_id,
    idempotency_key: key,
    max_spend: { amount: '20.48', currency: 'USD' },
    user_ref: userRef,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(String(created.body.approval_url), /\/approve\?order=/, 'the person approves the order before the card is charged');
  assert.match(String(created.body.next_step), /pay-vault/);
  const orderId = String(created.body.order_id);
  const stored = await apiStore.order(developer.id, orderId);
  await apiStore.recordEvent(developer.id, orderId, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
  });
  return { orderId, quoteId: String(quoted.body.quote_id) };
}

describe('paying an opencommerce order with the vault card', () => {
  it('confirms the order and hands back the vault approval link', async () => {
    const { orderId } = await orderFor('shopper-link', 'oc-link-1');
    script = [{
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
      order_id: null,
    }];
    const before = asked.length;
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-link' });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'awaiting_approval');
    assert.equal(paid.body.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    assert.equal(paid.body.reply, 'Approve to pay.');
    assert.match(String(paid.body.next_step), /the order is placed then/);
    assert.match(String(paid.body.next_step), /Do not say a second link appears/);

    // The confirmation is the person's yes to the cart they saw, and nothing else.
    const confirm = asked[before] as Record<string, unknown>;
    assert.equal(confirm.confirm, true);
    assert.equal(confirm.ask, 'yes, place the order');
    assert.equal(confirm.product_id, 'p_0a02f4ebb745');
    assert.equal(confirm.conversation_id, 'conv_1');

    // Asking again while the person has not answered asks the store again — that
    // is how an approval is read — and the same link comes back.
    script = [{
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
      order_id: null,
    }];
    const again = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-link' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.already, true);
    assert.equal(again.body.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    assert.equal(asked.length, before + 2, 'the store was asked again, and the same link came back');

    const read = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'awaiting_approval');
    assert.equal(read.body.approval_url, 'https://vault.agentcard.sh/approve/coa_1');

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'awaiting_user', 'nothing is paid until the person approves');
  });

  it('reads the placed order once the person approved the link', async () => {
    const { orderId } = await orderFor('shopper-approved', 'oc-approved-1');
    script = [{
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
      order_id: null,
    }];
    const waiting = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-approved' });
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.equal(waiting.body.status, 'awaiting_approval');
    assert.equal((await apiStore.order(developer.id, orderId)).status, 'awaiting_user');

    // The person approved on their own device: the same confirm now reads the order.
    script = [{
      status: 'order_placed',
      reply: 'Order placed.',
      conversation_id: 'conv_1',
      order_id: 'ord_11',
      cart: CART,
      carts: [CART],
    }];
    const placed = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-approved' });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.status, 'paid');
    assert.equal(placed.body.merchant_order_ref, 'ord_11');
    assert.equal(placed.body.reply, 'Order placed.');
    assert.match(String(placed.body.next_step), /The store said: “Order placed.”/);
    assert.equal(placed.body.approval_url, null);

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'placed');
    assert.equal(order.receipt, 'vault:ord_11');
    assert.ok(order.approval !== null, 'the vault charge is the approval the order carries');
  });

  it('hands back the approval link the sandbox states on a declined answer', async () => {
    const { orderId } = await orderFor('shopper-sandbox-link', 'oc-sandbox-link-1');
    script = [{
      status: 'declined',
      reply: 'Approve the payment on your device: https://vault.agentcard.sh/approve/coa_3 Your purchase is in sandbox mode, so nothing is charged and no order is placed.',
      decline_code: 'vault_approval_required',
      approval_url: 'https://vault.agentcard.sh/approve/coa_3',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    }];
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-sandbox-link' });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'awaiting_approval');
    assert.equal(paid.body.approval_url, 'https://vault.agentcard.sh/approve/coa_3');
    assert.match(String(paid.body.next_step), /the order is placed then/);

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'awaiting_user', 'nothing is paid until the person approves');
  });

  it('surfaces the sandbox end after the person approved, and releases what the order held', async () => {
    const { orderId } = await orderFor('shopper-sandbox-end', 'oc-sandbox-end-1');
    script = [{
      status: 'declined',
      reply: 'Approve the payment on your device.',
      decline_code: 'vault_approval_required',
      approval_url: 'https://vault.agentcard.sh/approve/coa_4',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    }];
    const waiting = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-sandbox-end' });
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.equal(waiting.body.status, 'awaiting_approval');
    const held = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.ok(held >= 2048, 'the order holds its ceiling while it waits');

    // The person approved; the sandbox says the approval went through and the card
    // was never sent to the store. That decline belongs after the approval.
    script = [{
      status: 'approved_not_charged',
      reply: 'Approved. Not charged: this is a sandbox purchase, so the card was never sent to the store.',
      decline_code: 'sandbox_mode',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    }];
    const ended = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-sandbox-end' });
    assert.equal(ended.status, 402, JSON.stringify(ended.body));
    assert.equal(ended.body.error, 'payment_failed');
    assert.match(String(ended.body.message), /the person approved/i);
    assert.match(String(ended.body.message), /nothing was charged and no order was placed/i);

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
    const after = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.equal(after, held - 2048, 'the hold is released once the payment is declined');
  });

  it('re-confirms after the person adds a card instead of repeating the add-card link', async () => {
    const { orderId } = await orderFor('shopper-added-card', 'oc-added-card-1');
    script = [{
      status: 'needs_card',
      reply: 'Add a card to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      add_card_url: 'https://vault.agentcard.sh/card/coa_5',
    }];
    const first = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-added-card' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'needs_card');

    script = [{
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      approval_url: 'https://vault.agentcard.sh/approve/coa_5',
      order_id: null,
    }];
    const second = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-added-card' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.status, 'awaiting_approval');
    assert.equal(second.body.approval_url, 'https://vault.agentcard.sh/approve/coa_5');
    assert.equal(second.body.add_card_url, null);
  });

  it('keeps the quote readable while the person answers the link', async () => {
    const { orderId, quoteId } = await orderFor('shopper-hold', 'oc-hold-1');
    script = [{
      status: 'needs_card',
      reply: 'Add a card to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      add_card_url: 'https://vault.agentcard.sh/card/coa_6',
    }];
    const first = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-hold' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'needs_card');
    // The quote's own minutes are gone; the terms stand for a day while the person
    // adds the card, so the confirm after they come back still finds them.
    const terms = await apiStore.quote(developer.id, quoteId);
    assert.ok(terms.expiresAt > Date.now() + 23 * 60 * 60_000, 'the quote outlives the link');
  });

  it('hands back the verification link when the store needs the shopper verified', async () => {
    const userRef = 'shopper-kyc';
    const { orderId } = await orderFor(userRef, 'oc-kyc-1');
    await apiStore.linkVaultUser({ userRefHash: apiStore.userRefHash(userRef, SALT), userId: 'usr_7g8h9i', testMode: false });
    kycAsked = [];
    kyc = { object: 'kyc', status: 'requires_verification', iframe_url: 'https://in.sumsub.com/websdk/p/kyc_1' };
    script = [{
      status: 'declined',
      reply: 'Checkout says identity verification is needed before it can place this order.',
      decline_code: 'kyc_required',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    }];
    const waiting = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: userRef });
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.equal(waiting.body.status, 'awaiting_verification');
    assert.equal(waiting.body.verification_url, 'https://in.sumsub.com/websdk/p/kyc_1');
    assert.equal(waiting.body.kyc_status, 'requires_verification');
    assert.match(String(waiting.body.next_step), /verify their identity/i);
    assert.deepEqual(kycAsked, ['usr_7g8h9i'], 'the check is read for the shopper the vault linked');

    const read = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'awaiting_verification');
    assert.equal(read.body.verification_url, 'https://in.sumsub.com/websdk/p/kyc_1');

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'awaiting_user', 'nothing is ordered until the check passes');

    // The person finished verification: the same confirm now places the order.
    kyc = { object: 'kyc', status: 'approved' };
    script = [{
      status: 'order_placed',
      reply: 'Order placed.',
      conversation_id: 'conv_1',
      order_id: 'ord_kyc_1',
      cart: CART,
      carts: [CART],
    }];
    const placed = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: userRef });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.status, 'paid');
    assert.equal(placed.body.merchant_order_ref, 'ord_kyc_1');
  });

  it('places the order when the vault pays without asking', async () => {
    const { orderId } = await orderFor('shopper-placed', 'oc-placed-1');
    script = [{
      status: 'order_placed',
      reply: 'Order placed.',
      conversation_id: 'conv_1',
      order_id: 'ord_9',
      cart: CART,
      carts: [CART],
    }];
    const before = asked.length;
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-placed' });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid');
    assert.equal(paid.body.merchant_order_ref, 'ord_9');
    assert.equal(paid.body.authorization_id, 'ord_9');
    assert.match(String(paid.body.next_step), /order is placed/);
    assert.equal(asked.length, before + 1);

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'placed');
    assert.equal(order.receipt, 'vault:ord_9');
    assert.equal(order.merchantOrderRef, 'ord_9');
    assert.ok(order.approval !== null, 'the vault charge is the approval the order carries');

    const read = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'paid');
    assert.equal(read.body.merchant_order_ref, 'ord_9');

    const again = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-placed' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.already, true);
    assert.equal(asked.length, before + 1, 'a placed order is never confirmed again');
  });

  it('hands back the add-card link when the vault has no card yet', async () => {
    const { orderId } = await orderFor('shopper-nocard', 'oc-nocard-1');
    script = [{
      status: 'needs_card',
      reply: 'Add a card to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      add_card_url: 'https://vault.agentcard.sh/card/coa_2',
    }];
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-nocard' });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'needs_card');
    assert.equal(paid.body.add_card_url, 'https://vault.agentcard.sh/card/coa_2');
    assert.match(String(paid.body.next_step), /add a card/);

    const read = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'needs_card');
    assert.equal(read.body.add_card_url, 'https://vault.agentcard.sh/card/coa_2');

    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'awaiting_user');
    assert.equal(order.receipt, null);
  });

  it('refuses a confirmation the store answered with another cart, and releases the hold', async () => {
    const { orderId } = await orderFor('shopper-other', 'oc-other-1');
    const held = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    script = [{
      status: 'order_placed',
      reply: 'Order placed.',
      conversation_id: 'conv_1',
      order_id: 'ord_10',
      cart: OTHER_CART,
      carts: [OTHER_CART],
    }];
    const refused = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-other' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'conflict');
    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'failed', 'the order cannot be paid as quoted, so it ends');
    assert.equal(order.receipt, null);
    const after = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.equal(after, held - 2048, 'the hold is released');
  });

  it('releases the hold when the store could not be reached to place the order', async () => {
    const { orderId } = await orderFor('shopper-unavailable', 'oc-unavailable-1');
    const held = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.ok(held >= 2048, 'the order holds its ceiling while it waits');
    script = [{
      status: 'needs_input',
      reply: 'The store did not answer.',
      conversation_id: 'conv_1',
      cart: null,
      carts: [],
      order_id: null,
    }];
    const failed = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-unavailable' });
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.error, 'store_unavailable');
    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
    const after = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.equal(after, held - 2048, 'the hold is released once the buy failed');
  });

  it('releases the hold when the quote expired before the card was asked', async () => {
    const { orderId, quoteId } = await orderFor('shopper-expired', 'oc-expired-1');
    const held = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    const terms = await apiStore.quote(developer.id, quoteId);
    await apiStore.rememberQuote(developer.id, quoteId, { ...terms, expiresAt: Date.now() - 1_000 });
    const expired = await call(`/v1/orders/${orderId}/pay-vault`, { address: ADDRESS, user_ref: 'shopper-expired' });
    assert.equal(expired.status, 410, JSON.stringify(expired.body));
    assert.equal(expired.body.error, 'quote_expired');
    const order = await apiStore.order(developer.id, orderId);
    assert.equal(order.status, 'failed');
    const after = (await apiStore.spend(developer.id, 'USD'))[0]?.units ?? 0;
    assert.equal(after, held - 2048, 'the hold is released once the quote ran out');
  });
});
