/**
 * Konga's own two surfaces, without a browser.
 *
 * The search page renders its product list into its own payload and the cart is a
 * GraphQL mutation the store answers for a guest, so what is checked here is that
 * the payload is read as the store wrote it and that a refusal is the store's own
 * words rather than a price this service invented.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KongaAdapter } from '../src/merchants/konga/adapter.ts';
import { KongaWebApi } from '../src/merchants/konga/webapi.ts';
import type { BrowserProvider } from '../src/browser/session.ts';

/** One product, as the search page renders it into `self.__next_f.push`. */
const products = [
  {
    sku: 6079907,
    product_id: '6079907',
    name: 'Rice - 5kg',
    brand: 'Big Bull',
    price: 11500,
    special_price: 11050,
    url_key: 'big-bull-rice-5kg-6079907',
    image_thumbnail: 'https://files.example/rice.png',
    stock: { in_stock: true, quantity: 4 },
    seller: { id: 1, name: 'Official TGI' },
  },
  {
    sku: 6079908,
    product_id: '6079908',
    name: 'Rice - 2.25kg',
    brand: 'Big Bull',
    price: 4700,
    special_price: null,
    url_key: 'big-bull-rice-2-25kg-6079908',
    image_thumbnail: '',
    stock: { in_stock: false, quantity: 0 },
    seller: { id: 1, name: 'Official TGI' },
  },
];

/** The page as Next renders it: one chunk carrying the product list. */
function searchPage(): string {
  const payload = `28:["$","$L5a",null,{"initialData":{"products":${JSON.stringify(products)},"total":2}}]`;
  return `<!doctype html><html><body><script>self.__next_f=self.__next_f||[]</script>`
    + `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script></body></html>`;
}

function api(options: { cartRefusal?: string } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url} ${String((init as { body?: string } | undefined)?.body ?? '')}`);
    if (url.includes('/search?')) {
      return new Response(searchPage(), { status: 200, headers: { 'content-type': 'text/html' } });
    }
    const query = String((init as { body?: string } | undefined)?.body ?? '');
    if (query.includes('addItemToCart') && options.cartRefusal !== undefined) {
      return new Response(JSON.stringify({ data: { addItemToCart: null }, errors: [{ message: options.cartRefusal }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (query.includes('product(product_id:')) {
      const id = /product\(product_id: (\d+)\)/.exec(query)?.[1];
      return new Response(
        JSON.stringify({
          data: {
            product: id === '6079907'
              ? {
                  sku: 6079907,
                  name: 'Rice - 5kg',
                  brand: 'Big Bull',
                  price: 11500,
                  special_price: 11050,
                  url_key: 'big-bull-rice-5kg-6079907',
                  image_thumbnail: 'https://files.example/rice.png',
                  stock: { in_stock: true, quantity: 4 },
                  seller: { id: 1, name: 'Official TGI' },
                }
              : null,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (query.includes('addItemToCart')) {
      return new Response(
        JSON.stringify({
          data: {
            addItemToCart: {
              cart_id: 41386020,
              amounts: [
                { amount: 11050, code: 'subtotal', title: 'Subtotal' },
                { amount: 11050, code: 'grand_total', title: 'Grand Total' },
              ],
              items: [{ products: [{ sku: 6079907, name: 'Rice - 5kg', price: 11050, requested_quantity: 1 }] }],
              messages: [],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ data: { getCart: null }, errors: [{ message: 'No cart_id or user token provided' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { calls, web: new KongaWebApi({ fetchImpl, webOrigin: 'https://www.konga.test', apiOrigin: 'https://api.konga.test' }) };
}

const context = { userId: 'user-hash-1', city: 'Lagos', device: 'desktop' as const };

/** A browser that refuses to be opened: the API path must not need one. */
function noBrowser(): BrowserProvider {
  return {
    run: async () => {
      throw new Error('a search the store answers over HTTP must not open a browser');
    },
  } as unknown as BrowserProvider;
}

describe('konga over its own HTTP surfaces', async () => {
  it('reads the products the search page rendered, at the price they sell at', async () => {
    const { web } = api();
    const found = await web.search('big bull rice', 5);

    assert.equal(found.length, 2);
    const [first] = found;
    assert.ok(first);
    assert.equal(first.sku, 6079907);
    assert.equal(first.name, 'Rice - 5kg');
    assert.equal(first.brand, 'Big Bull');
    // The special price is what it sells at, in the currency's own precision.
    assert.deepEqual(first.price, { currency: 'NGN', units: 1_105_000 });
    assert.equal(first.url, 'https://www.konga.test/product/big-bull-rice-5kg-6079907');
    assert.equal(first.inStock, true);
    assert.equal(found[1]?.inStock, false);
  });

  it('searches over HTTP without opening a browser', async () => {
    const { web } = api();
    const adapter = new KongaAdapter({ provider: noBrowser(), api: web });
    const found = await adapter.search({ query: 'big bull rice', limit: 5 }, context);

    assert.deepEqual(found.items.map((item) => item.id), ['konga:big-bull-rice-5kg-6079907', 'konga:big-bull-rice-2-25kg-6079908']);
    assert.equal(found.items[0]?.title, 'Big Bull Rice - 5kg');
    assert.deepEqual(found.items[0]?.price, { currency: 'NGN', units: 1_105_000 });
  });

  it('puts a line in the store own cart and reads the total it states', async () => {
    const { calls, web } = api();
    const cart = await web.addToCart({ sku: 6079907, quantity: 1 });

    assert.equal(cart.id, 41386020);
    assert.deepEqual(cart.subtotal, { currency: 'NGN', units: 1_105_000 });
    assert.deepEqual(cart.total, { currency: 'NGN', units: 1_105_000 });
    assert.deepEqual(cart.items.map((line) => [line.sku, line.quantity]), [[6079907, 1]]);
    // The store answers a first add with a refusal, so the read that primes it comes first.
    assert.ok(calls.some((call) => call.includes('getCart')));
    assert.ok(calls.some((call) => call.includes('addItemToCart')));
  });

  it('reads one product by its id from the store own product field, and null when it is not listed', async () => {
    const { web } = api();
    const product = await web.product(6079907);
    assert.ok(product);
    assert.equal(product.name, 'Rice - 5kg');
    assert.deepEqual(product.price, { currency: 'NGN', units: 1_105_000 });
    assert.equal(product.url, 'https://www.konga.test/product/big-bull-rice-5kg-6079907');
    assert.equal(product.inStock, true);
    assert.equal(await web.product(7061854), null);
  });

  it('refuses a cart in the store own words', async () => {
    const { web } = api({ cartRefusal: 'Unable to add cart item. Please try again' });
    await assert.rejects(
      () => web.addToCart({ sku: 6079908, quantity: 1 }),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'store_unavailable');
        assert.match(refused.message ?? '', /Unable to add cart item/);
        return true;
      },
    );
  });
});
