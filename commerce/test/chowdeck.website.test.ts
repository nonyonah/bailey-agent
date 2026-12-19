/**
 * Chowdeck over its own website API, with no MCP connection anywhere.
 *
 * The responses are the shapes chowdeck.com's own pages read: a place by name, the
 * shops that deliver there, and each shop's menu with its prices. What is being
 * checked is that the place decides the answer and that a query naming a category
 * still lands on a shelf.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChowdeckAdapter } from '../src/merchants/chowdeck/adapter.ts';
import { ChowdeckWebApi } from '../src/merchants/chowdeck/webapi.ts';

const PLACE = { predictions: [{ description: 'Wtc Estate Road, Ogui, Enugu', place_id: '17085841', types: ['street_address', 'geocode'] }] };
const CITY_ONLY = { predictions: [{ description: 'Enugu', place_id: '17081552', types: ['locality', 'political'] }] };

const VENDORS = [
  {
    id: 116143,
    name: 'Spar - Enugu',
    slug: 'spar-enugu',
    vendor_type: 'supermarket',
    location: 'Enugu',
    is_open: true,
    currency: 'NGN',
    logo_url: 'https://files.example/spar.png',
  },
  {
    id: 42,
    name: 'Closed Grocer',
    slug: 'closed-grocer',
    vendor_type: 'supermarket',
    location: 'Enugu',
    is_open: false,
    currency: 'NGN',
    logo_url: 'https://files.example/closed.png',
  },
];

/** The whole menu: a big shop lists thousands, and the preview lists a few. */
const FULL_MENU = [
  { id: 1732136, vendor_id: 116143, name: 'BIG BULL RICE 25KG', price: 3839900, currency: 'NGN', in_stock: true, category: { id: 112863, name: 'COMMODITIES' } },
  { id: 1009665, vendor_id: 116143, name: 'BIG BULL PARBOILED RICE 750G', price: 165500, currency: 'NGN', in_stock: true, category: { id: 74290, name: 'STAPLES & PULSES & OIL' } },
];

const MENU = [
  {
    name: 'STAPLES & PULSES & OIL',
    items: [
      { id: 1009665, vendor_id: 116143, name: 'BIG BULL PARBOILED RICE 750G', price: 165500, currency: 'NGN', in_stock: true, image: 'https://files.example/rice.png' },
      { id: 1006089, vendor_id: 116143, name: 'SUNOLA PARBOILED RICE 2KG', price: 532000, currency: 'NGN', in_stock: true },
      { id: 1001001, vendor_id: 116143, name: 'PEAK MILK 400G', price: 480000, currency: 'NGN', in_stock: true },
      { id: 1001002, vendor_id: 116143, name: 'OUT OF STOCK RICE', price: 900000, currency: 'NGN', in_stock: false },
    ],
  },
];

function api(options: { vendors?: unknown[]; byQuery?: Record<string, unknown[]>; places?: unknown; calls?: string[]; fullMenu?: boolean; cartIssues?: string[] } = {}) {
  const calls = options.calls ?? [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace('https://api.chowdeck.com', '');
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const asked = /query=([^&]*)/.exec(url)?.[1] ?? '';
    const route = (): unknown => {
      if (path.startsWith('/place/autocomplete/json')) return options.places ?? PLACE;
      if (path.startsWith('/place/details/json')) {
        return {
          result: {
            formatted_address: 'Wtc Estate Road, Ogui, Enugu',
            geometry: { location: { lat: 6.4303, lng: 7.5006 } },
            address_components: [
              { long_name: 'Ogui', types: ['locality'] },
              { long_name: 'Enugu', types: ['administrative_area_level_1'] },
              { long_name: 'Nigeria', types: ['country'] },
            ],
          },
        };
      }
      if (path === '/customer/address' && method === 'POST') return { status: 'success', data: { id: 17123423, pretty_name: 'Wtc Estate Road, Ogui, Enugu' } };
      if (path === '/customer/cart' && method === 'POST') {
        return {
          status: 'success',
          data: {
            id: 38046733,
            guest_id: 'chow-guest-1',
            total_price: 1_281_000,
            currency: 'NGN',
            validation_result: options.cartIssues === undefined ? [] : [{ issues: options.cartIssues.map((message) => ({ message })) }],
          },
        };
      }
      if (/^\/customer\/cart\/vendor\/\d+$/.test(path)) return { status: 'success', data: { id: 38046733, guest_id: 'chow-guest-1', total_price: 1_281_000, currency: 'NGN', validation_result: [] } };
      if (path === '/customer/search/product') return { status: 'success', data: options.byQuery?.[decodeURIComponent(asked)] ?? options.vendors ?? VENDORS };
      if (/^\/customer\/vendor\/\d+\/menu-category\/summary$/.test(path)) return { status: 'success', data: MENU };
      if (/^\/customer\/vendor\/\d+\/menu$/.test(path)) return { status: 'success', data: options.fullMenu === true ? FULL_MENU : [] };
      if (/^\/customer\/vendor\/\d+$/.test(path)) {
        return {
          status: 'success',
          data: { id: 116143, name: 'Spar  - Enugu', slug: 'spar-enugu', vendor_type: 'supermarket', location: 'Enugu', is_open: true, currency: 'NGN', delivery_price: 140000, minimum_order_amount: 100000 },
        };
      }
      return { status: 'success', data: null };
    };
    return new Response(JSON.stringify(route()), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return new ChowdeckWebApi({ fetchImpl });
}

function adapter(options: { vendors?: unknown[]; byQuery?: Record<string, unknown[]>; places?: unknown; calls?: string[]; fullMenu?: boolean; cartIssues?: string[] } = {}) {
  return new ChowdeckAdapter({ endpoint: 'https://example.invalid/mcp', tokens: async () => null, api: api(options) });
}

const context = { userId: 'user-hash-1', city: 'Enugu', device: 'desktop' as const };

describe('chowdeck over its own website', async () => {
  it('searches the place it was given and prices what the shop sells', async () => {
    const calls: string[] = [];
    const found = await adapter({ calls }).search({ query: 'rice', limit: 5 }, context);

    assert.deepEqual(found.items.map((item) => item.title), ['BIG BULL PARBOILED RICE 750G', 'SUNOLA PARBOILED RICE 2KG']);
    const [first] = found.items;
    assert.ok(first);
    assert.equal(first.id, 'chowdeck:116143:1009665');
    assert.deepEqual(first.price, { currency: 'NGN', units: 165_500 });
    assert.equal(first.image, 'https://files.example/rice.png');
    assert.equal(first.url, 'https://chowdeck.com/store/enugu/supermarkets/spar-enugu');
    assert.ok(calls[0]?.includes('/place/autocomplete/json?input=Enugu'));
    assert.ok(calls.some((call) => call.includes('address_id=17085841') && call.includes('query=rice')));
  });

  it('answers a category word with the shelf of the shop it matched', async () => {
    const found = await adapter().search({ query: 'groceries', limit: 3 }, context);

    assert.deepEqual(found.items.map((item) => item.title), [
      'BIG BULL PARBOILED RICE 750G',
      'SUNOLA PARBOILED RICE 2KG',
      'PEAK MILK 400G',
    ]);
  });

  it('asks only the shops that are open', async () => {
    const calls: string[] = [];
    await adapter({ calls }).search({ query: 'rice', limit: 5 }, context);

    assert.ok(calls.some((call) => call.includes('/customer/vendor/116143/menu-category/summary')));
    assert.ok(!calls.some((call) => call.includes('/customer/vendor/42/')));
  });

  it('refuses a search with no place to price against', async () => {
    await assert.rejects(
      () => adapter().search({ query: 'rice', limit: 5 }, { userId: 'user-hash-1', city: '', device: 'desktop' as const }),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'invalid_input');
        assert.match(refused.message ?? '', /place to deliver to/);
        return true;
      },
    );
  });

  it('finds an item the category preview never listed', async () => {
    const detail = await adapter({ fullMenu: true }).item('chowdeck:116143:1732136', context);

    assert.equal(detail.title, 'BIG BULL RICE 25KG');
    assert.deepEqual(detail.price, { currency: 'NGN', units: 3_839_900 });
  });

  it('falls back to the category preview when the menu answers nothing', async () => {
    const found = await adapter().search({ query: 'rice', limit: 5 }, context);

    assert.deepEqual(found.items.map((item) => item.title).slice(0, 1), ['BIG BULL PARBOILED RICE 750G']);
  });

  it('names an item from the shop menu', async () => {
    const detail = await adapter().item('chowdeck:116143:1001001', context);

    assert.equal(detail.title, 'PEAK MILK 400G');
    assert.deepEqual(detail.price, { currency: 'NGN', units: 480_000 });
    assert.equal(detail.image, '');
  });

  it('prices a basket with the store own cart, without a browser', async () => {
    const calls: string[] = [];
    const terms = await adapter({ calls }).quote({
      itemId: 'chowdeck:116143:1009665',
      quantity: 2,
      items: [
        { itemId: 'chowdeck:116143:1009665', quantity: 2 },
        { itemId: 'chowdeck:116143:1006089', quantity: 1 },
      ],
      mode: 'browser',
      delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: 'Ogui Road', city: 'Enugu', state: 'Enugu' } },
    } as never, context);

    assert.equal(terms.title, '2 items from Spar  - Enugu');
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 1_281_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 140_000 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 1_421_000 });
    assert.equal(terms.totalIsFinal, true);
    assert.ok(calls.some((call) => call.startsWith('POST /customer/cart')));
    assert.ok(calls.some((call) => call.startsWith('POST /customer/address')));
  });

  it('refuses a basket the store says is wrong, in the store own words', async () => {
    await assert.rejects(
      () => adapter({ cartIssues: ["Menu item 'BIG BULL RICE' is out of stock."] }).quote({
        itemId: 'chowdeck:116143:1009665',
        quantity: 1,
        mode: 'browser',
        delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: 'Ogui Road', city: 'Enugu', state: 'Enugu' } },
      } as never, context),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'not_found');
        assert.match(refused.message ?? '', /out of stock/);
        return true;
      },
    );
  });

  it('offers only the website while the agent connection is off', async () => {
    assert.deepEqual(adapter().modes, ['browser']);
    assert.deepEqual(
      new ChowdeckAdapter({ endpoint: 'https://example.invalid/mcp', tokens: async () => null, mcp: true }).modes,
      ['handoff', 'browser'],
    );

    await assert.rejects(
      () => adapter().quote({
        itemId: 'chowdeck:116143:1009665',
        quantity: 1,
        delivery: { type: 'address', address: { street: 'Ogui Road', city: 'Enugu', state: 'Enugu', country: 'NG' } },
        mode: 'handoff',
      } as never, context),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'merchant_unsupported');
        assert.match(refused.message ?? '', /mode "browser"/);
        return true;
      },
    );
  });

  it('turns an aisle into the shop that stocks it, and answers with staples', async () => {
    const found = await adapter({ byQuery: { groceries: [], supermarket: VENDORS } })
      .search({ query: 'groceries', limit: 3, address: 'Ogui Road, Enugu' }, context);

    assert.deepEqual(found.items.map((item) => item.title), [
      'BIG BULL PARBOILED RICE 750G',
      'SUNOLA PARBOILED RICE 2KG',
      'PEAK MILK 400G',
    ]);
  });

  it('asks for a street when the person only named a city', async () => {
    await assert.rejects(
      () => adapter({ places: CITY_ONLY, vendors: [] }).search({ query: 'rice', limit: 5 }, context),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'not_found');
        assert.match(refused.message ?? '', /street and area/);
        return true;
      },
    );
  });

  it('says what to do when the place matches no shop at all', async () => {
    await assert.rejects(
      () => adapter({ vendors: [] }).search({ query: 'rhubarb', limit: 5 }, context),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'not_found');
        assert.match(refused.message ?? '', /no shop for "rhubarb"/);
        return true;
      },
    );
  });
});
