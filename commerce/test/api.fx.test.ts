/**
 * The API converts at the rate the fx service states, not at a constant.
 *
 * The pinned COMMERCE_NGN_PER_USD is only the fallback before the market answers;
 * the cap check and the two-shelf search both read the same live rate, so they
 * cannot disagree about what a dollar is worth.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/api/server.ts';
import { FixedRate } from '../src/core/fx.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteRequest, type QuoteTerms, type SearchItem } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';

const SALT = 'api-fx-salt-0123456789abcdef0123';
const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

function dollarShop(): MerchantAdapter {
  return {
    id: 'opencommerce',
    modes: ['handoff'],
    rails: ['card_vault'],
    allowlist: [],
    async search(): Promise<{ items: readonly SearchItem[]; cached: boolean }> {
      return {
        items: [{
          id: 'opencommerce:p_plush@Amazon',
          merchant: 'opencommerce',
          title: 'Pokémon Pikachu Sleeping Plush',
          price: parseMoney('10.00', 'USD'),
          image: '',
          url: 'https://amazon.test/dp/1',
        }],
        cached: false,
      };
    },
    async item() {
      throw new Error('not used');
    },
    async quote(request: QuoteRequest): Promise<QuoteTerms> {
      const now = Date.now();
      const unit = parseMoney('29.97', 'USD');
      return {
        merchant: 'opencommerce',
        itemId: request.itemId,
        title: 'Pokémon Pikachu Sleeping Plush',
        quantity: 1,
        unitPrice: unit,
        subtotal: unit,
        fees: { delivery: parseMoney('0.01', 'USD'), service: parseMoney('0.75', 'USD'), other: [] },
        total: parseMoney('30.72', 'USD'),
        totalIsFinal: false,
        paymentMethod: 'vaulted_card',
        mode: 'handoff',
        delivery: { summary: 'Lekki, Lagos', targetHash: 'h' },
        createdAt: now,
        expiresAt: now + 90_000,
      };
    },
    async startOrder() {
      throw new Error('not used');
    },
    async getStatus() {
      return null;
    },
  };
}

function localShop(): MerchantAdapter {
  return {
    id: 'chowdeck',
    modes: ['handoff'],
    rails: [],
    allowlist: [],
    async search() {
      return { items: [], cached: false };
    },
    async item() {
      throw new Error('not used');
    },
    async quote() {
      throw new Error('not used');
    },
    async startOrder() {
      throw new Error('not used');
    },
    async getStatus() {
      return null;
    },
  };
}

let directory: string;
let store: Store;
let key: string;
let base: string;
let close: () => Promise<void>;

before(async () => {
  // The pinned value is deliberately different from the rate the service states,
  // so a conversion that reads the env instead of the service is caught.
  process.env.COMMERCE_NGN_PER_USD = '1600';
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-api-fx-'));
  store = new Store(path.join(directory, 'fx.db'));
  key = (await store.registerDeveloper({ name: 'api-fx', testMode: true })).apiKey;
  const registry = new AdapterRegistry();
  registry.register(dollarShop());
  registry.register(localShop());
  const api = createApiServer({
    store,
    registry,
    fx: new FixedRate(2_000),
    userSalt: SALT,
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000.00', 'NGN'),
      daily: parseMoney('200000.00', 'NGN'),
      weekly: parseMoney('1000000.00', 'NGN'),
      monthly: parseMoney('2000000.00', 'NGN'),
    }),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  close = async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
  };
});

after(async () => {
  await close();
  await store.close();
  await rm(directory, { recursive: true, force: true });
  delete process.env.COMMERCE_NGN_PER_USD;
});

const call = (route: string, body: Record<string, unknown>) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  });

describe('the API converts at the rate the fx service states', async () => {
  it('checks the cap at the service rate, not the pinned one', async () => {
    const quoted = await call('/v1/quote', {
      item_id: 'opencommerce:p_plush@Amazon',
      quantity: 1,
      mode: 'handoff',
      delivery: { type: 'address', address: ADDRESS },
    });
    const quote = (await quoted.json()) as Record<string, any>;
    assert.equal(quoted.status, 200, JSON.stringify(quote));
    const response = await call('/v1/orders', {
      quote_id: quote.quote_id,
      mode: 'handoff',
      idempotency_key: 'fx-over-1',
      max_spend: { amount: '35.00', currency: 'USD' },
      user_ref: 'person-fx-1',
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 402, JSON.stringify(body));
    // $35.00 at 2,000 is ₦70,000, not the ₦56,000 the pinned 1,600 would give.
    assert.match(body.message, /35\.00 USD is above the per-order cap of 50000\.00 NGN \(70000\.00 NGN at 2000 naira per dollar\)/);
  });

  it('prices the global shelf in naira at the service rate', async () => {
    const response = await call('/v1/search', { query: 'plush', city: 'Lagos' });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    const global = body.items.find((item: { merchant: string }) => item.merchant === 'opencommerce');
    assert.ok(global, 'the global shelf is in the list');
    // $10.00 at 2,000 is ₦20,000, with the store's own price beside it.
    assert.deepEqual(global.price, { amount: '20000.00', currency: 'NGN' });
    assert.deepEqual(global.price_original, { amount: '10.00', currency: 'USD' });
  });

  it('prices a named dollar shelf in naira too, and says the quote in naira', async () => {
    const response = await call('/v1/search', { query: 'plush', merchant: 'opencommerce', city: 'Lagos' });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.items[0].merchant, 'opencommerce');
    assert.deepEqual(body.items[0].price, { amount: '20000.00', currency: 'NGN' });
    assert.deepEqual(body.items[0].price_original, { amount: '10.00', currency: 'USD' });

    const quoted = await call('/v1/quote', {
      item_id: 'opencommerce:p_plush@Amazon',
      quantity: 1,
      mode: 'handoff',
      delivery: { type: 'address', address: ADDRESS },
    });
    const quote = (await quoted.json()) as Record<string, any>;
    assert.equal(quoted.status, 200, JSON.stringify(quote));
    // The store charges dollars; the person is told the naira it costs today.
    assert.deepEqual(quote.total, { amount: '30.72', currency: 'USD' });
    assert.deepEqual(quote.total_local, { amount: '61440.00', currency: 'NGN' });
    assert.equal(quote.fx_rate, 2_000);
  });

  it('shows the rate it converted at on health, without waiting for the market', async () => {
    const response = await fetch(`${base}/healthz`);
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.fx, { rate: 2_000, source: 'fixed', at: null, age_seconds: null, error: null });
  });
});
