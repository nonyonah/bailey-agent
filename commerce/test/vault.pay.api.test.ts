/**
 * The pay-vault route: a store order paid with the card its person stored.
 *
 * The browser is stood in for here — what a checkout page does is tested against a
 * real page in `browser.vaultpay.test.ts`. This file holds the API to what a caller
 * sees: the approval it is handed, the payment it can read back, and the order the
 * payment is written into when the person finally answers.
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
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';
import { PlaywrightProvider } from '../src/browser/session.ts';
import type { VaultPayCapture, VaultPayDecision } from '../src/browser/vaultpay.ts';
import type { VaultCheckouts } from '../src/payments/vaultcheckout.ts';
import type { VaultOrderPayment, VaultOrderPaymentInput } from '../src/payments/vaultflow.ts';
import { CommerceError } from '../src/core/errors.ts';

const ADDRESS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
});

const naira = (value: string) => parseMoney(value, 'NGN');

const CAPTURE: VaultPayCapture = {
  authorizationId: 'coa_1',
  approvalUrl: 'https://vault.agentcard.sh/approve/coa_1',
  expiresAt: '2026-12-15T12:40:00.000Z',
  amountDisplay: '₦16,699.00',
};

const PAID: VaultPayDecision = {
  outcome: 'paid',
  authorizationId: 'coa_1',
  replayed: true,
  chargedAmount: 1_669_900,
  chargedKind: 'exact',
  reason: null,
};

const DECLINED: VaultPayDecision = {
  outcome: 'declined',
  authorizationId: 'coa_1',
  replayed: false,
  chargedAmount: null,
  chargedKind: null,
  reason: 'the person declined the payment',
};

/** What the route starts, in place of a browser: the caller decides how it ends. */
let plan: () => VaultOrderPayment;
const calls: VaultOrderPaymentInput[] = [];
const vaultPay = (input: VaultOrderPaymentInput): VaultOrderPayment => {
  calls.push(input);
  return plan();
};
const pending = () => {
  let resolve!: (decision: VaultPayDecision) => void;
  const decision = new Promise<VaultPayDecision>((done) => {
    resolve = done;
  });
  return { decision, resolve };
};
const starts = (capture: Promise<VaultPayCapture>) => (): VaultOrderPayment => ({
  capture,
  decision: new Promise<VaultPayDecision>(() => undefined),
});
/** A start that fails to reach the checkout: the promise is safe to ask late. */
function brokenStart(error: Error): () => VaultOrderPayment {
  let fail!: (reason: Error) => void;
  const capture = new Promise<VaultPayCapture>((_resolve, reject) => {
    fail = reject;
  });
  capture.catch(() => undefined);
  setTimeout(() => fail(error), 50);
  return starts(capture);
}
/** A start whose ending the test decides: the approval exists first, as it does live. */
let decide: (decision: VaultPayDecision) => void = () => undefined;
const withDecision = (capture: VaultPayCapture = CAPTURE) => (): VaultOrderPayment => {
  const settled = pending();
  decide = settled.resolve;
  return { capture: Promise.resolve(capture), decision: settled.decision };
};

async function until(
  read: () => Promise<Record<string, any>>,
  done: (body: Record<string, any>) => boolean,
  label: string,
): Promise<Record<string, any>> {
  for (let tries = 0; tries < 200; tries += 1) {
    const body = await read();
    if (done(body)) return body;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

const checkouts = {} as VaultCheckouts;

let store: { origin: string; close(): Promise<void> };
let api: { base: string; key: string; close(): Promise<void> };
let narrow: { base: string; key: string };
let apiStore: Store;
let developer: { id: string; apiKey: string };

async function shop(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/cart/add.js') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [{ id: 4_549_034_950_6857, quantity: 1 }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><body><h1>Indomie Instant Noodles Chicken 70 g x40</h1>'
      + '<p>₦12,200.00</p><button name="checkout">Checkout</button></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

before(async () => {
  store = await shop();
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-vaultpay-'));
  apiStore = new Store(path.join(directory, 'vaultpay.db'));
  developer = await apiStore.registerDeveloper({ name: 'vault pay', testMode: true });
  const provider = new PlaywrightProvider({
    auditDir: path.join(directory, 'audit'),
    allowLocalhttp: true,
    launch: async () => {
      throw new Error('no browser is used in this test');
    },
  });
  const options = {
    store: apiStore,
    registry: new AdapterRegistry(),
    provider,
    userSalt: SALT,
    approvalSecret: 'b'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: naira('50000.00'), daily: naira('200000.00'), weekly: naira('1000000.00'), monthly: naira('2000000.00') }),
    vaultCheckouts: checkouts,
    vaultPay,
  };
  const server = createApiServer(options);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The same order book, without a vault rail: what a deployment that has no
  // Agentcard credentials answers.
  const withoutRail = createApiServer({ ...options, vaultCheckouts: null });
  await new Promise<void>((resolve) => withoutRail.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => withoutRail.close(() => resolve()));
      await apiStore.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  narrow = {
    base: `http://127.0.0.1:${(withoutRail.address() as AddressInfo).port}`,
    key: developer.apiKey,
  };
});

after(async () => {
  await api.close();
  await store.close();
});

const createOrder = (userRef: string) =>
  fetch(`${api.base}/v1/stores/checkout`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `${store.origin}/products/indomie`,
      variant_id: '45490349506857',
      price: { amount: '12200.00', currency: 'NGN' },
      max_spend: { amount: '20000.00', currency: 'NGN' },
      address: ADDRESS,
      user_ref: userRef,
    }),
  });

const payVault = (base: string, id: string, userRef: string, body: Record<string, unknown> = { address: ADDRESS }) =>
  fetch(`${base}/v1/orders/${id}/pay-vault`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify({ user_ref: userRef, ...body }),
  });

const readVault = (id: string) =>
  fetch(`${api.base}/v1/orders/${id}/pay-vault`, { headers: { 'x-api-key': api.key } });

async function approve(orderId: string, challengeId: string): Promise<void> {
  const order = await apiStore.order(developer.id, orderId);
  await apiStore.recordEvent(developer.id, orderId, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId, verifiedAt: Date.now(), termsHash: order.termsHash },
  });
}

/** An order with a ceiling, approved by the person, on a user with this scope. */
async function approvedOrder(userRef: string): Promise<string> {
  const answered = await createOrder(userRef);
  const body = (await answered.json()) as Record<string, any>;
  assert.equal(answered.status, 201, JSON.stringify(body));
  const id = String(body.order_id);
  await approve(id, `challenge-${userRef}`);
  return id;
}

/** The hash an order carries for a user scope: the same salt the API was given. */
const SALT = 'vaultpay-salt-0123456789abcdef01';
async function storeCard(userRef: string, userId: string): Promise<void> {
  await apiStore.linkVaultUser({ userRefHash: apiStore.userRefHash(userRef, SALT), userId, testMode: true });
}

describe('paying a store order with the vault card', () => {
  it('refuses before the person approved the order', async () => {
    const answered = await createOrder('buyer-unapproved');
    const body = (await answered.json()) as Record<string, any>;
    const refused = await payVault(api.base, String(body.order_id), 'buyer-unapproved');
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as Record<string, any>).error, 'approval_required');
    assert.equal(calls.length, 0);
  });

  it('asks for a stored card rather than starting a browser without one', async () => {
    const id = await approvedOrder('buyer-nocard');
    const refused = await payVault(api.base, id, 'buyer-nocard');
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 409, JSON.stringify(body));
    assert.equal(body.error, 'approval_required');
    assert.equal(body.vault, 'agentcard');
    assert.match(String(body.message), /vault link/);
    assert.equal(calls.length, 0);
  });

  it('answers a deployment without the rail that it has none', async () => {
    const id = await approvedOrder('buyer-norail');
    const refused = await payVault(narrow.base, id, 'buyer-norail');
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 503, JSON.stringify(body));
    assert.equal(body.error, 'rail_unavailable');
    assert.equal(calls.length, 0);
  });
  it('starts the payment on the store\'s own checkout and hands back the approval', async () => {
    const userRef = 'buyer-card';
    const id = await approvedOrder(userRef);
    await storeCard(userRef, 'usr_vault_1');
    plan = withDecision();

    const answered = await payVault(api.base, id, userRef);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.order_id, id);
    assert.equal(body.status, 'awaiting_approval');
    assert.equal(body.authorization_id, 'coa_1');
    assert.equal(body.approval_url, CAPTURE.approvalUrl);
    assert.equal(body.amount_display, '₦16,699.00');
    assert.equal(body.expires_at, CAPTURE.expiresAt);
    assert.match(String(body.next_step), /send this link/i);

    // The browser is pointed at this order: this store, this card, this address.
    assert.equal(calls.length, 1);
    const started = calls[0] as VaultOrderPaymentInput;
    assert.equal(started.order.id, id);
    assert.equal(started.vaultUserId, 'usr_vault_1');
    assert.equal(started.variantId, '45490349506857');
    assert.equal(started.address.city, 'Lekki');
    assert.equal(started.checkouts, checkouts);
    assert.equal(started.order.total.currency, 'NGN', 'the approval is stated in the order currency');
  });

  it('answers the same approval instead of starting a second checkout', async () => {
    const id = String((await apiStore.orders(developer.id)).find((order) => order.status === 'awaiting_user'
      || order.status === 'paid')?.id);
    const orders = await apiStore.orders(developer.id);
    const target = orders.find((order) => order.status === 'awaiting_user');
    assert.ok(target, 'the first order is still waiting for its payment');
    const expected = target.id;
    assert.equal(typeof id, 'string');
    const answered = await payVault(api.base, expected, 'buyer-card');
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.already, true);
    assert.equal(body.approval_url, CAPTURE.approvalUrl);
    assert.equal(calls.length, 1, 'the store was opened once, not twice');
  });

  it('reads where the payment stands without touching the store again', async () => {
    const target = (await apiStore.orders(developer.id)).find((order) => order.status === 'awaiting_user');
    assert.ok(target);
    const answered = await readVault(target.id);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.status, 'awaiting_approval');
    assert.equal(body.authorization_id, 'coa_1');
    assert.match(String(body.next_step), /approve/i);
    assert.equal(calls.length, 1);
  });

  it('records the payment on the order when the person approves', async () => {
    const target = (await apiStore.orders(developer.id)).find((order) => order.status === 'awaiting_user');
    assert.ok(target);
    decide(PAID);

    const body = await until(
      async () => (await readVault(target.id)).json() as Promise<Record<string, any>>,
      (seen) => seen.status === 'paid',
      'the payment to be recorded as paid',
    );
    assert.equal(body.order_id, target.id);
    assert.equal(body.authorization_id, 'coa_1');

    const order = await apiStore.order(developer.id, target.id);
    assert.equal(order.status, 'paid');
    assert.equal(order.receipt, 'vault:coa_1');

    // A second start answers the payment already made, not a new one.
    const again = await payVault(api.base, target.id, 'buyer-card');
    const echoed = (await again.json()) as Record<string, any>;
    assert.equal(again.status, 200);
    assert.equal(echoed.already, true);
    assert.equal(echoed.authorization_id, 'coa_1');
    assert.equal(calls.length, 1);
  });

  it('records a refusal and leaves the order unpaid', async () => {
    const userRef = 'buyer-declined';
    const id = await approvedOrder(userRef);
    await storeCard(userRef, 'usr_vault_2');
    plan = withDecision();

    const answered = await payVault(api.base, id, userRef);
    assert.equal(answered.status, 200, await answered.text());
    decide(DECLINED);

    const body = await until(
      async () => (await readVault(id)).json() as Promise<Record<string, any>>,
      (seen) => seen.status === 'declined',
      'the refusal to be recorded',
    );
    assert.match(String(body.reason), /declined/);
    const order = await apiStore.order(developer.id, id);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
  });

  it('answers a checkout it could not start, and reads it as failed', async () => {
    const userRef = 'buyer-broken';
    const id = await approvedOrder(userRef);
    await storeCard(userRef, 'usr_vault_3');
    plan = brokenStart(new CommerceError('merchant_unsupported', 'this checkout has no pay control to press'));

    const refused = await payVault(api.base, id, userRef);
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 422, JSON.stringify(body));
    assert.equal(body.error, 'merchant_unsupported');

    const seen = await until(
      async () => (await readVault(id)).json() as Promise<Record<string, any>>,
      (state) => state.status === 'failed',
      'the failed payment to be readable',
    );
    assert.match(String(seen.reason), /pay control/);
    const order = await apiStore.order(developer.id, id);
    assert.equal(order.status, 'awaiting_user', 'the order is still the person\'s to pay another way');
  });
});
