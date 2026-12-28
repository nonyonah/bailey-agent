/**
 * A delivery address abroad takes an international phone number.
 *
 * The phone rule used to be +234 only, which refused a US store a US number.
 * A Nigerian address keeps the local form; anywhere else takes E.164.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import type { AdapterRegistry, MerchantAdapter, QuoteRequest, QuoteTerms } from '../src/core/merchant.ts';

const userSalt = 's'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const caps = {
  perOrder: parseMoney('500000.00', 'NGN'),
  daily: parseMoney('1000000.00', 'NGN'),
  weekly: parseMoney('2000000.00', 'NGN'),
  monthly: parseMoney('5000000.00', 'NGN'),
};

let db: Store;
let directory: string;
let base: string;
let apiKey: string;
let server: ReturnType<typeof createApiServer>;

const adapter: MerchantAdapter = {
  id: 'konga',
  modes: ['handoff', 'browser'],
  rails: ['bank_transfer'],
  allowlist: ['www.konga.com'],
  search: async () => ({ items: [], cached: false }) as never,
  item: async () => ({}) as never,
  quote: async (request: QuoteRequest): Promise<QuoteTerms> => {
    const now = Date.now();
    const total = parseMoney('100000.00', 'NGN');
    const zero = { currency: 'NGN' as const, units: 0 };
    return {
      merchant: 'konga',
      itemId: request.itemId,
      title: 'Notebook',
      quantity: request.quantity,
      unitPrice: total,
      subtotal: total,
      fees: { delivery: zero, service: zero, other: [] },
      total,
      totalIsFinal: true,
      paymentMethod: 'merchant_checkout',
      mode: 'handoff',
      delivery: { summary: 'New York, NY', targetHash: 't'.repeat(32) },
      createdAt: now,
      expiresAt: now + 90_000,
    };
  },
  startOrder: async () => ({ merchantOrderId: 'x', url: 'https://www.konga.com/cart' }),
  getStatus: async () => null,
};

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-phone-'));
  db = new Store(path.join(directory, 'phone.db'));
  const developer = await db.registerDeveloper({ name: 'Phone', testMode: true });
  apiKey = developer.apiKey;
  const registry = {
    get: () => adapter,
    has: () => true,
    list: () => [adapter],
  } as unknown as AdapterRegistry;
  server = createApiServer({
    store: db,
    registry,
    userSalt,
    approvalSecret,
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => caps,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

async function quote(address: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}/v1/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ item_id: 'konga:notebook', delivery: { type: 'address', address } }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe('delivery phone numbers', async () => {
  const baseAddress = { name: 'Ada Obi', street: '1 Main St', city: 'New York', state: 'NY' };

  it('accepts an international number for an address abroad', async () => {
    const result = await quote({ ...baseAddress, phone: '+12125550199', country: 'US' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.merchant, 'konga');
  });

  it('refuses a number that is not in international form', async () => {
    const result = await quote({ ...baseAddress, phone: '08012345678', country: 'US' });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'invalid_input');
    assert.match(String(result.body.message), /E\.164/);
  });

  it('keeps the Nigerian +234 rule for a Nigerian address and one with no country', async () => {
    for (const address of [
      { name: 'Ada Obi', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos', phone: '+12125550199', country: 'NG' },
      { name: 'Ada Obi', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos', phone: '+12125550199' },
    ]) {
      const result = await quote(address);
      assert.equal(result.status, 400);
      assert.equal(result.body.error, 'invalid_input');
      assert.match(String(result.body.message), /\+234/);
    }
    const nigerian = await quote({ name: 'Ada Obi', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos', phone: '+2348012345678', country: 'NG' });
    assert.equal(nigerian.status, 200, JSON.stringify(nigerian.body));
  });
});
