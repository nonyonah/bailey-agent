/**
 * Cancelling an order, and the two moments it must refuse.
 *
 * Cancelling is the person's way out of an order they no longer want. It is only
 * honest while nothing has moved: once the store has the order, or while a card
 * approval that can still pay is open, "cancelled" would be a promise this service
 * cannot keep.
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
import { PlaywrightProvider } from '../src/browser/session.ts';
import { Store } from '../src/core/store.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';
import type { VaultCheckouts } from '../src/payments/vaultcheckout.ts';
import type { VaultOrderPayment, VaultOrderPaymentInput } from '../src/payments/vaultflow.ts';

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
const SALT = 'cancel-salt-0123456789abcdef01234';

let shop: { origin: string; close(): Promise<void> };
let api: { base: string; key: string; close(): Promise<void> };
let apiStore: Store;
let developer: { id: string; apiKey: string };

const starts: VaultOrderPayment[] = [
  {
    capture: Promise.resolve({
      authorizationId: 'coa_1',
      approvalUrl: 'https://vault.agentcard.sh/approve/coa_1',
      expiresAt: '2026-12-15T12:40:00.000Z',
      amountDisplay: '₦16,699.00',
    }),
    decision: new Promise(() => undefined),
  },
];

before(async () => {
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/cart/add.js') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [{ id: 4_549_034_950_6857, quantity: 1 }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><body><h1>Indomie Instant Noodles Chicken 70 g x40</h1><p>₦12,200.00</p></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  shop = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };

  const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cancel-'));
  apiStore = new Store(path.join(directory, 'cancel.db'));
  developer = await apiStore.registerDeveloper({ name: 'canceller', testMode: true });
  const apiServer = createApiServer({
    store: apiStore,
    registry: new AdapterRegistry(),
    userSalt: SALT,
    approvalSecret: 'c'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: naira('50000.00'), daily: naira('200000.00'), weekly: naira('1000000.00'), monthly: naira('2000000.00') }),
    // The store is never driven here: the checkout is stubbed and the vault payment
    // is stood in for, so this browser exists only to satisfy the route's own check.
    provider: new PlaywrightProvider({
      auditDir: path.join(directory, 'audit'),
      allowLocalhttp: true,
      launch: async () => {
        throw new Error('no browser is used in this test');
      },
    }),
    vaultCheckouts: {} as VaultCheckouts,
    vaultPay: (_input: VaultOrderPaymentInput) => starts[0] as VaultOrderPayment,
  });
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await apiStore.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
  await shop.close();
});

const call = async (method: 'GET' | 'POST', route: string, body: Record<string, unknown> = {}) => {
  const answered = await fetch(`${api.base}${route}`, {
    method,
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
  return { status: answered.status, body: (await answered.json()) as Record<string, any> };
};

async function newOrder(userRef: string): Promise<string> {
  const created = await call('POST', '/v1/stores/checkout', {
    url: `${shop.origin}/products/indomie`,
    variant_id: '45490349506857',
    price: { amount: '12200.00', currency: 'NGN' },
    max_spend: { amount: '20000.00', currency: 'NGN' },
    address: ADDRESS,
    user_ref: userRef,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return String(created.body.order_id);
}

async function approve(orderId: string): Promise<void> {
  const order = await apiStore.order(developer.id, orderId);
  await apiStore.recordEvent(developer.id, orderId, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'challenge-1', verifiedAt: Date.now(), termsHash: order.termsHash },
  });
}

describe('cancelling an order nothing has moved on', () => {
  it('cancels a quoted order and says nothing was charged', async () => {
    const id = await newOrder('buyer-cancel-quoted');
    const cancelled = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-quoted' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.status, 'cancelled');
    assert.equal(cancelled.body.receipt, null);

    const read = await call('GET', `/v1/orders/${id}`);
    assert.equal(read.body.status, 'cancelled');
  });

  it('will not cancel it twice, nor pay it afterwards', async () => {
    const id = await newOrder('buyer-cancel-twice');
    assert.equal((await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-twice' })).status, 200);
    const again = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-twice' });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.error, 'conflict');
    assert.match(String(again.body.message), /cannot be cancelled/);
  });

  it('refuses an order that has no such id', async () => {
    const missing = await call('POST', '/v1/orders/ord_000000000000000000000000/cancel', { user_ref: 'buyer-cancel-missing' });
    assert.equal(missing.status, 404);
  });

  it('requires proof of ownership: no user_ref or another person cannot cancel the order', async () => {
    const id = await newOrder('buyer-cancel-owner');
    // A key shared by many people is not proof of whose order this is.
    const anonymous = await call('POST', `/v1/orders/${id}/cancel`);
    assert.equal(anonymous.status, 400, JSON.stringify(anonymous.body));
    assert.equal(anonymous.body.error, 'invalid_input');
    assert.match(String(anonymous.body.message), /user_ref is required/);
    const someoneElse = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-someone-else' });
    assert.equal(someoneElse.status, 404, JSON.stringify(someoneElse.body));
    assert.equal(someoneElse.body.error, 'not_found');
    const order = await apiStore.order(developer.id, id);
    assert.notEqual(order.status, 'cancelled', 'a refused cancel leaves the order untouched');
    // The owner's own call cancels it.
    const owner = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-owner' });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(owner.body.status, 'cancelled');
  });
});

describe('cancelling an order money has moved on', () => {
  it('refuses a paid order instead of pretending', async () => {
    const id = await newOrder('buyer-cancel-paid');
    await approve(id);
    await apiStore.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, { receipt: 'ps_1' });
    const refused = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: 'buyer-cancel-paid' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(String(refused.body.message), /a paid order cannot be cancelled/);
  });

  it('refuses while a card approval is open, because that link can still pay', async () => {
    const userRef = 'buyer-cancel-vault';
    const id = await newOrder(userRef);
    await approve(id);
    await apiStore.linkVaultUser({ userRefHash: apiStore.userRefHash(userRef, SALT), userId: 'usr_cancel_1', testMode: true });
    const started = await call('POST', `/v1/orders/${id}/pay-vault`, { address: ADDRESS, user_ref: userRef });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.status, 'awaiting_approval');

    const refused = await call('POST', `/v1/orders/${id}/cancel`, { user_ref: userRef });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(String(refused.body.message), /card approval is open/);
    assert.equal(refused.body.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    const read = await call('GET', `/v1/orders/${id}`);
    assert.equal(read.body.status, 'awaiting_user', 'the order is untouched by the refusal');
  });
});
