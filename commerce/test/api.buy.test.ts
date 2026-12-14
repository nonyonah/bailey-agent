/**
 * Buying from the API: a store that speaks UCP, an address, and the vault.
 *
 * The route has three jobs and each has its own refusal: a store without a UCP
 * checkout, a deployment without a vault, and a person without a card. The last
 * one answers with the setup page rather than an error, because nothing was
 * charged and one page fixes it.
 *
 * One server is shared by the tests that need the vault on: starting a database
 * costs more than every assertion below it.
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
import { CommerceError } from '../src/core/errors.ts';
import { Store } from '../src/core/store.ts';
import type { MerchantCheck, SetupLinkInput, UcpPurchase, UcpPurchaseRequest, UcpPurchases } from '../src/payments/sapiom.ts';

const ADDRESS = {
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
};

class FakePurchases implements UcpPurchases {
  readonly id = 'sapiom' as const;
  readonly bought: UcpPurchaseRequest[] = [];
  readonly links: SetupLinkInput[] = [];
  /** When set, the next buy refuses the way the vault would. */
  fails: CommerceError | null = null;
  answer: UcpPurchase = { transactionId: 'tx_1', step: 'approval', nextAction: 'approval', approvalUrl: 'https://pay.sapiom.ai/a/1' };

  async merchant(_origin: string): Promise<MerchantCheck> {
    return { supported: true, protocol: 'ucp' };
  }

  async buy(request: UcpPurchaseRequest): Promise<UcpPurchase> {
    if (this.fails) throw this.fails;
    this.bought.push(request);
    return this.answer;
  }

  async transaction(_id: string): Promise<UcpPurchase> {
    return this.answer;
  }

  async setupLink(input: SetupLinkInput = {}): Promise<{ url: string }> {
    this.links.push(input);
    return { url: 'https://pay.sapiom.ai/setup/abc' };
  }
}

/** A store that publishes a UCP profile and answers the commerce verbs over MCP. */
async function ucpStore(options: { profile?: boolean } = {}): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    if (request.url === '/.well-known/ucp') {
      if (options.profile === false) {
        response.writeHead(404).end('{"error":"not_found"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ucp: {
          version: '2026-08-25',
          services: { 'dev.ucp.shopping': [{ endpoint: '/api/ucp/mcp' }] },
          capabilities: { 'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }] },
        },
      }));
      return;
    }
    if (request.url === '/api/ucp/mcp') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString()) as { id: number };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            structuredContent: {
              products: [{
                title: 'Indomie Instant Noodles Chicken 70 g x40',
                variants: [{ id: 'gid://shopify/ProductVariant/1', price: { amount: 1_220_000, currency: 'NGN' } }],
              }],
            },
          },
        }));
      });
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>store</title><h1>A store</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Api {
  readonly base: string;
  readonly key: string;
  close(): Promise<void>;
}

async function startApi(payments: UcpPurchases | null): Promise<Api> {
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-buy-'));
  const store = new Store(path.join(directory, 'buy.db'));
  const developer = await store.registerDeveloper({ name: 'buy', testMode: true });
  const api = createApiServer({
    store,
    registry: new AdapterRegistry(),
    ...(payments ? { payments } : {}),
    // The agent profile a store fetches has to be an https URI, so the public
    // origin is fixed here rather than taken from the loopback request.
    publicUrl: 'https://bailey.example',
    userSalt: 'test-salt-0123456789abcdef0123456789',
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: { currency: 'NGN', units: 5_000_000 }, daily: { currency: 'NGN', units: 20_000_000 }, weekly: { currency: 'NGN', units: 100_000_000 }, monthly: { currency: 'NGN', units: 200_000_000 } }),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const post = (base: string, key: string, body: unknown) =>
  fetch(`${base}/v1/stores/buy`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json', 'idempotency-key': 'buy-1' },
    body: JSON.stringify(body),
  });

let api: Api;
let payments: FakePurchases;
let store: { origin: string; close: () => Promise<void> };
let plainStore: { origin: string; close: () => Promise<void> };

before(async () => {
  payments = new FakePurchases();
  store = await ucpStore();
  plainStore = await ucpStore({ profile: false });
  api = await startApi(payments);
});

after(async () => {
  await api.close();
  await store.close();
  await plainStore.close();
});

describe('buying from a UCP store through the API', () => {
  it('finds the item, sends the address to the vault, and asks the person to approve', async () => {
    const answered = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200);
    assert.equal(body.transaction.id, 'tx_1');
    assert.equal(body.transaction.step, 'approval');
    assert.equal(body.transaction.approval_url, 'https://pay.sapiom.ai/a/1');
    assert.equal(body.items[0].id, 'gid://shopify/ProductVariant/1');
    assert.equal(body.currency, 'NGN');
    assert.equal(body.idempotency_key, 'buy-1');
    assert.match(String(body.next_step), /approves/);

    const sent = payments.bought[0];
    assert.equal(sent?.shipping.address.address_country, 'NG');
    assert.equal(sent?.shipping.address.address_locality, 'Lekki');
    assert.equal(sent?.shipping.contact?.email, 'shopper@example.com');
    assert.equal(sent?.idempotencyKey, 'buy-1');
    assert.equal(sent?.name, '127.0.0.1');
  });

  it('reports a merchant-confirmed order as a purchase, not an approval', async () => {
    payments.answer = { transactionId: 'tx_2', step: 'closed', nextAction: 'closed', order: { outcome: 'confirmed', label: '#1008' } };
    try {
      const answered = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS });
      const body = (await answered.json()) as Record<string, any>;
      assert.equal(answered.status, 201);
      assert.equal(body.transaction.order.outcome, 'confirmed');
      assert.match(String(body.next_step), /confirmed the order/);
    } finally {
      payments.answer = { transactionId: 'tx_1', step: 'approval', nextAction: 'approval', approvalUrl: 'https://pay.sapiom.ai/a/1' };
    }
  });

  it('answers a person with no card with the page where they add one', async () => {
    payments.fails = new CommerceError('approval_required', 'No saved card can pay for this transaction.', { vault: 'sapiom', vault_code: 'no_saved_card' });
    try {
      const answered = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS });
      const body = (await answered.json()) as Record<string, any>;
      assert.equal(answered.status, 409);
      assert.equal(body.error, 'approval_required');
      assert.equal(body.setup_url, 'https://pay.sapiom.ai/setup/abc');
      assert.match(String(body.message), /Nothing was charged/);
      assert.equal(payments.links.at(-1)?.email, 'shopper@example.com');
    } finally {
      payments.fails = null;
    }
  });

  it('refuses a store with no UCP checkout instead of pretending', async () => {
    const answered = await post(api.base, api.key, { store: plainStore.origin, query: 'kettle', address: ADDRESS });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 422);
    assert.equal(body.error, 'merchant_unsupported');
    assert.equal(body.tier, 'browser');
  });

  it('refuses an address a checkout could not be filled from', async () => {
    const answered = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: { ...ADDRESS, street: '' } });
    assert.equal(answered.status, 400);
    assert.equal(((await answered.json()) as Record<string, unknown>).error, 'invalid_input');
  });

  it('refuses a purchase that says nothing about what to buy', async () => {
    const answered = await post(api.base, api.key, { store: store.origin, address: ADDRESS });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 400);
    assert.match(String(body.message), /what to buy/);
  });
});

describe('the card setup page', () => {
  it('hands back a link and never a card', async () => {
    const answered = await fetch(`${api.base}/v1/cards/setup-link`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'shopper@example.com', budget: { value: '200.00', currency: 'USD' } }),
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 201);
    assert.equal(body.setup_url, 'https://pay.sapiom.ai/setup/abc');
    assert.deepEqual(payments.links.at(-1), { email: 'shopper@example.com', budget: { value: '200.00', currency: 'USD' } });
  });

  it('refuses a budget with an amount and no currency', async () => {
    const answered = await fetch(`${api.base}/v1/cards/setup-link`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify({ budget: { value: '200.00' } }),
    });
    assert.equal(answered.status, 400);
  });
});

describe('reading a purchase back', () => {
  it('reports the merchant’s own confirmation', async () => {
    payments.answer = { transactionId: 'tx_9', step: 'closed', nextAction: 'closed', order: { outcome: 'confirmed', label: '#1008' } };
    try {
      const answered = await fetch(`${api.base}/v1/purchases/tx_9`, { headers: { 'x-api-key': api.key } });
      const body = (await answered.json()) as Record<string, any>;
      assert.equal(answered.status, 200);
      assert.equal(body.placed, true);
      assert.equal(body.transaction.order.label, '#1008');
    } finally {
      payments.answer = { transactionId: 'tx_1', step: 'approval', nextAction: 'approval', approvalUrl: 'https://pay.sapiom.ai/a/1' };
    }
  });

  it('refuses a deployment with no vault', async () => {
    const bare = await startApi(null);
    try {
      const answered = await post(bare.base, bare.key, { store: store.origin, query: 'indomie', address: ADDRESS });
      assert.equal(answered.status, 503);
      assert.equal(((await answered.json()) as Record<string, unknown>).error, 'rail_unavailable');
    } finally {
      await bare.close();
    }
  });
});

describe('a ceiling the person set', () => {
  const person = 'ceiling-person';
  const readLimits = async () =>
    (await (await fetch(`${api.base}/v1/spend-limits?user_ref=${person}`, { headers: { 'x-api-key': api.key } })).json()) as Record<string, any>;
  const setLimits = (body: Record<string, unknown>) =>
    fetch(`${api.base}/v1/spend-limits`, {
      method: 'PUT',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify({ user_ref: person, ...body }),
    });

  it('shows the deployment defaults until the person sets their own', async () => {
    const body = await readLimits();
    assert.equal(body.limits.per_order, '50000.00');
    assert.equal(body.limits.updated_at, null);
    assert.deepEqual(body.fields.map((field: { key: string }) => field.key), ['per_order', 'daily', 'weekly']);
    assert.equal(body.spent.today, '0.00');
  });

  it('refuses a purchase above the per-purchase limit before the vault is asked', async () => {
    assert.equal((await setLimits({ per_order: '10000', daily: '12000', weekly: '12000' })).status, 200);
    const before = payments.bought.length;
    const refused = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS, user_ref: person });
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 402);
    assert.equal(body.error, 'spend_cap');
    assert.match(String(body.message), /per-purchase limit/);
    assert.equal(payments.bought.length, before, 'no transaction was opened at the vault');
    assert.equal((await readLimits()).spent.today, '0.00', 'a refused purchase is not spent');
  });

  it('measures the second order of the day against the day', async () => {
    assert.equal((await setLimits({ per_order: '15000', daily: '20000', weekly: '40000' })).status, 200);
    const first = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS, user_ref: person });
    assert.equal(first.status, 200);
    const second = await post(api.base, api.key, { store: store.origin, query: 'indomie', address: ADDRESS, user_ref: person });
    const body = (await second.json()) as Record<string, any>;
    assert.equal(second.status, 402);
    assert.equal(body.error, 'spend_cap');
    assert.match(String(body.message), /daily limit/);
    assert.equal((await readLimits()).spent.today, '12200.00');
  });

  it('refuses a limit past the deployment ceiling', async () => {
    const answered = await setLimits({ per_order: '900000', daily: '900000', weekly: '900000' });
    assert.equal(answered.status, 400);
    assert.equal(((await answered.json()) as Record<string, unknown>).error, 'invalid_input');
  });
});
