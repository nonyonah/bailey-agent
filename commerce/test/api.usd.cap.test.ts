/**
 * A dollar quote bought against naira caps.
 *
 * The deployment's ceilings are set in naira and a shop abroad prices in dollars,
 * so the ceiling is converted at the stated rate rather than compared across
 * currencies. Before this, a USD buy died with "currency mismatch" from the
 * comparison itself, and a refusal never said what the cap was.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteRequest, type QuoteTerms } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store, type Developer } from '../src/core/store.ts';

const SALT = 'usd-cap-salt-0123456789abcdef0123';
const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

/** A shop abroad: it prices in dollars and hands off. */
function dollarShop(): MerchantAdapter {
  return {
    id: 'opencommerce',
    modes: ['handoff'],
    rails: ['card_vault'],
    allowlist: [],
    async search() {
      return { items: [], cached: false };
    },
    async item() {
      throw new Error('not used');
    },
    async quote(request: QuoteRequest): Promise<QuoteTerms> {
      const now = Date.now();
      const unit = parseMoney('29.97', 'USD');
      const service = parseMoney('0.75', 'USD');
      return {
        merchant: 'opencommerce',
        itemId: request.itemId,
        title: 'Pokémon Pikachu Sleeping Plush - 18-Inch',
        quantity: 1,
        unitPrice: unit,
        subtotal: unit,
        fees: { delivery: parseMoney('0.01', 'USD'), service, other: [] },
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

let directory: string;
let store: Store;
let developer: Developer;
let key: string;
let base: string;
let close: () => Promise<void>;

before(async () => {
  process.env.COMMERCE_NGN_PER_USD = '1600';
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-usd-cap-'));
  store = new Store(path.join(directory, 'cap.db'));
  const created = await store.registerDeveloper({ name: 'usd-cap', testMode: true });
  developer = created;
  key = created.apiKey;
  const registry = new AdapterRegistry();
  registry.register(dollarShop());
  const api = createApiServer({
    store,
    registry,
    userSalt: SALT,
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    // The deployment's defaults: ₦50,000 per order, ₦200,000 a day.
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

async function quote(): Promise<string> {
  const response = await call('/v1/quote', {
    item_id: 'opencommerce:p_plush@Amazon',
    quantity: 1,
    mode: 'handoff',
    delivery: { type: 'address', address: ADDRESS },
  });
  const body = (await response.json()) as Record<string, any>;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.total, { amount: '30.72', currency: 'USD' });
  return String(body.quote_id);
}

describe('a USD quote bought against naira caps', async () => {
  it('refuses a $35 ceiling against the ₦50,000 per-order cap, naming both figures', async () => {
    const quoteId = await quote();
    const response = await call('/v1/orders', {
      quote_id: quoteId,
      mode: 'handoff',
      idempotency_key: 'usd-over-1',
      max_spend: { amount: '35.00', currency: 'USD' },
      user_ref: 'person-usd-1',
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 402, JSON.stringify(body));
    assert.equal(body.error, 'spend_cap');
    // The cap, its currency, and the converted figure the person can act on.
    assert.match(body.message, /35\.00 USD is above the per-order cap of 50000\.00 NGN \(56000\.00 NGN at 1600 naira per dollar\)/);
    assert.deepEqual(body.cap, { currency: 'NGN', units: 5_000_000 });
    assert.deepEqual(body.converted, { currency: 'NGN', units: 5_600_000 });
  });

  it('creates the order when the ceiling fits inside the naira cap', async () => {
    const quoteId = await quote();
    const response = await call('/v1/orders', {
      quote_id: quoteId,
      mode: 'handoff',
      idempotency_key: 'usd-under-1',
      max_spend: { amount: '31.00', currency: 'USD' },
      user_ref: 'person-usd-1',
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.merchant, 'opencommerce');
    assert.deepEqual(body.total, { amount: '30.72', currency: 'USD' });
    assert.deepEqual(body.max_spend, { amount: '31.00', currency: 'USD' });
    // $31.00 is ₦49,600 at the stated rate, and that is what the naira window holds.
    const spend = await store.spend(developer.id, 'NGN');
    assert.equal(spend.find((entry) => entry.window === 'daily')?.units, 4_960_000);
  });

  it('holds a person to their own per-order shopping cap, not the shipped one', async () => {
    await store.saveStockLimits({
      userRefHash: store.userRefHash('person-usd-raised', SALT),
      buy_per_usd: '2.00',
      buy_weekly_usd: '10.00',
      send_usdc: '25',
      shop_per_order: '150000.00',
      send_eth: '0.05',
      send_sol: '0.05',
      currency: 'NGN',
      updated_at: 1,
    });
    const quoteId = await quote();
    const response = await call('/v1/orders', {
      quote_id: quoteId,
      mode: 'handoff',
      idempotency_key: 'usd-raised-1',
      max_spend: { amount: '70.00', currency: 'USD' },
      user_ref: 'person-usd-raised',
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 201, JSON.stringify(body));

    await store.saveStockLimits({
      userRefHash: store.userRefHash('person-usd-lowered', SALT),
      buy_per_usd: '2.00',
      buy_weekly_usd: '10.00',
      send_usdc: '25',
      shop_per_order: '40000.00',
      send_eth: '0.05',
      send_sol: '0.05',
      currency: 'NGN',
      updated_at: 1,
    });
    const secondQuote = await quote();
    const refused = await call('/v1/orders', {
      quote_id: secondQuote,
      mode: 'handoff',
      idempotency_key: 'usd-lowered-1',
      max_spend: { amount: '31.00', currency: 'USD' },
      user_ref: 'person-usd-lowered',
    });
    const refusedBody = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 402, JSON.stringify(refusedBody));
    assert.equal(refusedBody.error, 'spend_cap');
    assert.match(refusedBody.message, /above the per-order cap of 40000\.00 NGN/);
  });

  it('refuses a naira ceiling on a dollar quote, naming the currency the quote priced', async () => {
    const quoteId = await quote();
    const response = await call('/v1/orders', {
      quote_id: quoteId,
      mode: 'handoff',
      idempotency_key: 'usd-wrong-currency-1',
      max_spend: { amount: '50000.00', currency: 'NGN' },
      user_ref: 'person-usd-1',
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'invalid_input');
    assert.match(body.message, /max_spend must be in USD, the currency the quote priced, not NGN/);
  });
});
