/**
 * A plain search asks both shelves.
 *
 * The person asking for rice should see the shop that delivers to them and the
 * global stores opencommerce reaches, in one list, priced in the money they spend.
 * The local answer is the fast one and decides what "local" means; the global one
 * is a shopping call that runs 25–40s, so it gets a budget and a search is never
 * held up by it.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type SearchItem, type SearchResult } from '../src/core/merchant.ts';
import { CommerceError } from '../src/core/errors.ts';
import { Store } from '../src/core/store.ts';

const SALT = 'search-both-salt-0123456789abcdef';

function shelf(id: string, items: SearchItem[], delayMs = 0): MerchantAdapter {
  return {
    id,
    modes: ['handoff'],
    rails: ['card_vault'],
    allowlist: [],
    async search(): Promise<SearchResult> {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { items, cached: false };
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

const LOCAL: SearchItem[] = [
  { id: 'chowdeck:1:2', merchant: 'chowdeck', title: 'Mama Gold Rice 5kg', price: { currency: 'NGN', units: 850_000 }, image: '', url: '' },
];

const GLOBAL: SearchItem[] = [
  { id: 'opencommerce:p_1@Amazon', merchant: 'opencommerce', title: 'Kindle Paperwhite', price: { currency: 'USD', units: 13_999 }, image: '', url: 'https://amazon.test/dp/1' },
];

let directory: string;
let store: Store;
let key: string;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-search-both-'));
  store = new Store(path.join(directory, 'search.db'));
  key = (await store.registerDeveloper({ name: 'search-both', testMode: true })).apiKey;
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

async function withApi<T>(adapters: MerchantAdapter[], run: (base: string) => Promise<T>): Promise<T> {
  const registry = new AdapterRegistry();
  for (const adapter of adapters) registry.register(adapter);
  const api = createApiServer({
    store,
    registry,
    userSalt: SALT,
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: { currency: 'NGN', units: 5_000_000 },
      daily: { currency: 'NGN', units: 20_000_000 },
      weekly: { currency: 'NGN', units: 100_000_000 },
      monthly: { currency: 'NGN', units: 200_000_000 },
    }),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    return await run(base);
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
}

const search = (base: string, body: Record<string, unknown>) =>
  fetch(`${base}/v1/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  });

describe('a plain search asks both shelves', async () => {
  it('merges the local shelf and the global one, in the money the person spends', async () => {
    process.env.COMMERCE_NGN_PER_USD = '1600';
    await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, { query: 'rice', city: 'Enugu' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.items.length, 2);
      // The shop that delivers to them comes first.
      assert.equal(body.items[0].merchant, 'chowdeck');
      assert.deepEqual(body.items[0].price, { amount: '8500.00', currency: 'NGN' });
      // The global price is converted, with the store's own number beside it.
      assert.equal(body.items[1].merchant, 'opencommerce');
      assert.deepEqual(body.items[1].price, { amount: '223984.00', currency: 'NGN' });
      assert.deepEqual(body.items[1].price_original, { amount: '139.99', currency: 'USD' });
      assert.deepEqual(body.sources.map((source: { merchant: string }) => source.merchant), ['chowdeck', 'opencommerce']);
    });
  });

  it('answers with the local shelf when the global one is slow', async () => {
    process.env.COMMERCE_OPENCOMMERCE_SEARCH_SECONDS = '0.05';
    try {
      await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL, 5_000)], async (base) => {
        const started = Date.now();
        const response = await search(base, { query: 'rice', city: 'Enugu' });
        const body = (await response.json()) as Record<string, any>;
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.ok(Date.now() - started < 3_000, 'the slow shelf did not hold the search');
        assert.equal(body.items.length, 1);
        assert.equal(body.items[0].merchant, 'chowdeck');
        assert.equal(body.sources[1].timed_out, true);
        assert.deepEqual(body.sources[1], { merchant: 'opencommerce', count: 0, failed: true, timed_out: true });
      });
    } finally {
      delete process.env.COMMERCE_OPENCOMMERCE_SEARCH_SECONDS;
    }
  });

  it('marks a slow local shelf as failed and timed out, and still answers from the global one', async () => {
    process.env.COMMERCE_SEARCH_SHELF_SECONDS = '0.05';
    try {
      await withApi([shelf('chowdeck', LOCAL, 5_000), shelf('opencommerce', GLOBAL)], async (base) => {
        const started = Date.now();
        const response = await search(base, { query: 'rice', city: 'Enugu' });
        const body = (await response.json()) as Record<string, any>;
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.ok(Date.now() - started < 3_000, 'the slow local shelf did not hold the search');
        assert.equal(body.items.length, 1);
        assert.equal(body.items[0].merchant, 'opencommerce');
        assert.deepEqual(body.sources[0], { merchant: 'chowdeck', count: 0, failed: true, timed_out: true });
        assert.deepEqual(body.sources[1], { merchant: 'opencommerce', count: 1 });
      });
    } finally {
      delete process.env.COMMERCE_SEARCH_SHELF_SECONDS;
    }
  });

  it('says why the local shelf failed instead of calling an empty list a miss', async () => {
    const reason = 'this person has not connected their Chowdeck account yet: no connection is filed under "ada" (abcd1234)';
    const refused: MerchantAdapter = {
      ...shelf('chowdeck', []),
      async search() {
        throw new CommerceError('approval_required', reason);
      },
    };
    await withApi([refused, shelf('opencommerce', [])], async (base) => {
      const response = await search(base, { query: 'rice', city: 'Enugu' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.items.length, 0);
      assert.equal(body.sources[0].failed, true);
      assert.equal(body.sources[0].reason, reason);
      assert.match(body.note, /not connected their Chowdeck account/);
    });
  });

  it('answers within the overall search budget when both shelves are slow', async () => {
    process.env.COMMERCE_SEARCH_SHELF_SECONDS = '5';
    process.env.COMMERCE_SEARCH_SECONDS = '0.05';
    try {
      await withApi([shelf('chowdeck', LOCAL, 5_000), shelf('opencommerce', GLOBAL, 5_000)], async (base) => {
        const started = Date.now();
        const response = await search(base, { query: 'rice', city: 'Enugu' });
        const body = (await response.json()) as Record<string, any>;
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.ok(Date.now() - started < 3_000, 'the overall budget did not hold the search');
        assert.equal(body.items.length, 0);
        assert.deepEqual(body.sources[0], { merchant: 'chowdeck', count: 0, failed: true, timed_out: true });
        assert.deepEqual(body.sources[1], { merchant: 'opencommerce', count: 0, failed: true, timed_out: true });
      });
    } finally {
      delete process.env.COMMERCE_SEARCH_SHELF_SECONDS;
      delete process.env.COMMERCE_SEARCH_SECONDS;
    }
  });

  it('keeps the store currency for a named shelf outside Nigeria', async () => {
    process.env.COMMERCE_NGN_PER_USD = '1600';
    await withApi([shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, { query: 'mug', merchant: 'opencommerce', city: 'London', country: 'United Kingdom' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.items.length, 1);
      assert.deepEqual(body.items[0].price, { amount: '139.99', currency: 'USD' });
      assert.equal(body.items[0].price_original, undefined);
    });
  });

  it('asks opencommerce alone for a flight, and not the grocery shelf', async () => {
    let seen = '';
    let localCalls = 0;
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      localCalls += 1;
      return searchLocal(input, context);
    };
    const far = shelf('opencommerce', [
      { id: 'opencommerce:seat@Wakanow', merchant: 'opencommerce', title: 'Air Peace 07:00 LOS-ABV', price: { currency: 'NGN', units: 8_500_000 }, image: '', url: 'https://flights.wakanow.com/book' },
    ]);
    const searchFar = far.search.bind(far);
    far.search = async (input, context) => {
      seen = input.query;
      return searchFar(input, context);
    };
    await withApi([local, far], async (base) => {
      const response = await search(base, {
        query: 'flight',
        origin: 'LOS',
        destination: 'ABV',
        departure_date: '2026-12-28',
        adults: 1,
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(localCalls, 0, 'a flight is not a grocery search');
      assert.equal(body.merchant, 'opencommerce');
      assert.equal(body.travel, true);
      assert.equal(body.sources, undefined);
      assert.equal(body.items.length, 1);
      assert.equal(body.items[0].id, 'opencommerce:seat@Wakanow');
      assert.equal(seen, 'flight from LOS to ABV on 2026-12-28 1 adult');
      assert.match(body.note, /opencommerce/);
      assert.match(body.note, /approval link/);
    });
  });

  it('asks opencommerce for a hotel, and not the grocery shelf', async () => {
    let seen = '';
    let localCalls = 0;
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      localCalls += 1;
      return searchLocal(input, context);
    };
    const far = shelf('opencommerce', [
      { id: 'opencommerce:hilton', merchant: 'opencommerce', title: 'Transcorp Hilton', price: { currency: 'NGN', units: 8_500_000 }, image: '', url: '' },
    ]);
    const searchFar = far.search.bind(far);
    far.search = async (input, context) => {
      seen = input.query;
      return searchFar(input, context);
    };
    await withApi([local, far], async (base) => {
      const response = await search(base, {
        query: 'a hotel in Enugu',
        merchant: 'booking',
        city: 'Enugu',
        check_in: '2026-12-28',
        check_out: '2026-12-30',
        adults: 2,
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(localCalls, 0, 'a hotel is not a grocery search');
      assert.equal(body.merchant, 'opencommerce');
      assert.equal(body.hotel, true);
      assert.equal(body.travel, undefined);
      assert.equal(body.items[0].merchant, 'opencommerce');
      assert.equal(seen, 'a hotel in Enugu check-in 2026-12-28 check-out 2026-12-30 2 adults');
      assert.match(body.note, /opencommerce/);
      assert.doesNotMatch(body.note, /Booking.com rooms/);
    });
  });

  it('rewrites a flights merchant to opencommerce and refuses when that account is missing', async () => {
    let stubCalls = 0;
    const stub = shelf('flights', [
      { id: 'wakanow:LOS:ABV:2026-12-28:1', merchant: 'flights', title: 'LOS to ABV', price: { currency: 'NGN', units: 0 }, image: '', url: 'https://flights.wakanow.com' },
    ]);
    const searchStub = stub.search.bind(stub);
    stub.search = async (input, context) => {
      stubCalls += 1;
      return searchStub(input, context);
    };
    await withApi([stub], async (base) => {
      const response = await search(base, { query: 'a flight from Lagos to Abuja', merchant: 'flights' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 403, JSON.stringify(body));
      assert.equal(body.error, 'merchant_blocked');
      assert.equal(stubCalls, 0, 'the Wakanow stub is not the travel path');
    });
  });

  it('asks one shop when the person names one', async () => {
    await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, { query: 'rice', merchant: 'opencommerce', city: 'Enugu' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.items.length, 1);
      assert.equal(body.items[0].merchant, 'opencommerce');
      assert.equal(body.sources, undefined, 'a named shop is not a fan-out');
    });
  });

  it('quotes the global shelf through Crossmint Agent Checkouts when the Crossmint vault is ready', async () => {
    const crossmint = {
      ...shelf('crossmint', [
        { id: 'crossmint:https://amazon.test/dp/1', merchant: 'crossmint', title: 'Kindle Paperwhite', price: { currency: 'USD', units: 13_999 }, image: '', url: 'https://amazon.test/dp/1' },
      ]),
      vault: { id: 'crossmint', enabled: true },
    } as MerchantAdapter & { vault: { id: string; enabled: boolean } };
    await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL), crossmint], async (base) => {
      const response = await search(base, { query: 'rice', city: 'Enugu' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.items.length, 2);
      assert.equal(body.items[1].merchant, 'crossmint');
      assert.equal(body.items[1].id, 'crossmint:https://amazon.test/dp/1');
      assert.deepEqual(body.sources.map((source: { merchant: string }) => source.merchant), ['chowdeck', 'crossmint']);
    });
  });

  it('asks for a location on the first search instead of guessing Lagos', async () => {
    let calls = 0;
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      calls += 1;
      return searchLocal(input, context);
    };
    await withApi([local, shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, { query: 'rice', user_ref: 'location-user-1' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.location_required, true);
      assert.deepEqual(body.missing, ['location']);
      assert.match(body.ask, /Where are you located/);
      assert.match(body.ask, /city and country/);
      assert.equal(body.items.length, 0);
      assert.equal(calls, 0, 'no shelf runs without a location');
    });
  });

  it('remembers the location passed on search, so the next search needs none', async () => {
    const seen: Array<{ city: string; country?: string; currency?: string; address?: string }> = [];
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      seen.push({
        city: context.city,
        ...(context.country ? { country: context.country } : {}),
        ...(context.currency ? { currency: context.currency } : {}),
        ...(context.address ? { address: context.address } : {}),
      });
      return searchLocal(input, context);
    };
    await withApi([local, shelf('opencommerce', GLOBAL)], async (base) => {
      const first = await search(base, {
        query: 'rice',
        city: 'Enugu',
        country: 'Nigeria',
        address: '9 Ogui Road, Enugu',
        user_ref: 'location-user-2',
      });
      const firstBody = (await first.json()) as Record<string, any>;
      assert.equal(first.status, 200, JSON.stringify(firstBody));
      assert.equal(firstBody.items.length, 2);
      assert.equal(firstBody.location_required, undefined);
      const second = await search(base, { query: 'rice', user_ref: 'location-user-2' });
      const secondBody = (await second.json()) as Record<string, any>;
      assert.equal(second.status, 200, JSON.stringify(secondBody));
      assert.equal(secondBody.location_required, undefined);
      assert.equal(secondBody.items.length, 2);
      assert.deepEqual(seen[0], { city: 'Enugu', country: 'NG', currency: 'NGN', address: '9 Ogui Road, Enugu' });
      assert.deepEqual(seen[1], { city: 'Enugu', country: 'NG', currency: 'NGN', address: '9 Ogui Road, Enugu' });
    });
  });

  it('keeps the saved country and address when a later search names only the city', async () => {
    const seen: Array<{ city: string; country?: string; address?: string }> = [];
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      seen.push({
        city: context.city,
        ...(context.country ? { country: context.country } : {}),
        ...(context.address ? { address: context.address } : {}),
      });
      return searchLocal(input, context);
    };
    await withApi([local, shelf('opencommerce', GLOBAL)], async (base) => {
      await search(base, {
        query: 'rice',
        city: 'Enugu',
        country: 'Nigeria',
        address: '9 Ogui Road, Enugu',
        user_ref: 'location-user-6',
      });
      const second = await search(base, { query: 'milk', city: 'Abuja', user_ref: 'location-user-6' });
      const body = (await second.json()) as Record<string, any>;
      assert.equal(second.status, 200, JSON.stringify(body));
      assert.equal(body.location_required, undefined);
      assert.deepEqual(seen[1], { city: 'Abuja', country: 'NG', address: '9 Ogui Road, Enugu' });
    });
  });

  it('asks for the city when only the country is known', async () => {
    await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, { query: 'rice', country: 'Nigeria', user_ref: 'location-user-3' });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.location_required, true);
      assert.deepEqual(body.missing, ['city']);
      assert.match(body.ask, /Which city/);
    });
  });

  it('skips the Nigerian shelves outside Nigeria and passes the country and currency to the global shelf', async () => {
    let localCalls = 0;
    const local = shelf('chowdeck', LOCAL);
    const searchLocal = local.search.bind(local);
    local.search = async (input, context) => {
      localCalls += 1;
      return searchLocal(input, context);
    };
    let farContext: { city: string; country?: string; currency?: string } | null = null;
    const far = shelf('opencommerce', GLOBAL);
    const searchFar = far.search.bind(far);
    far.search = async (input, context) => {
      farContext = {
        city: context.city,
        ...(context.country ? { country: context.country } : {}),
        ...(context.currency ? { currency: context.currency } : {}),
      };
      return searchFar(input, context);
    };
    await withApi([local, far], async (base) => {
      const response = await search(base, {
        query: 'rice',
        city: 'Austin',
        country: 'United States',
        user_ref: 'location-user-4',
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(localCalls, 0, 'the Nigerian shelf is not searched for a person in the United States');
      assert.deepEqual(farContext, { city: 'Austin', country: 'US', currency: 'USD' });
      assert.equal(body.merchant, 'opencommerce');
      assert.equal(body.items.length, 1);
      assert.equal(body.items[0].merchant, 'opencommerce');
      // The dollar price is not converted into naira for a person spending dollars.
      assert.deepEqual(body.items[0].price, { amount: '139.99', currency: 'USD' });
      assert.equal(body.items[0].price_original, undefined);
      assert.deepEqual(body.sources.map((source: { merchant: string }) => source.merchant), ['opencommerce']);
    });
  });

  it('refuses a Nigerian shelf when the person is outside Nigeria', async () => {
    await withApi([shelf('chowdeck', LOCAL), shelf('opencommerce', GLOBAL)], async (base) => {
      const response = await search(base, {
        query: 'rice',
        merchant: 'chowdeck',
        city: 'Austin',
        country: 'US',
        user_ref: 'location-user-5',
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 403, JSON.stringify(body));
      assert.equal(body.error, 'merchant_blocked');
      assert.match(body.message, /Nigeria only/);
    });
  });
});
