/**
 * A Konga handoff quote prices from the store's product field before it opens
 * the product page. The page can outlast the queue; the field is the same one
 * search already read.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KongaAdapter } from '../src/merchants/konga/adapter.ts';
import { KongaWebApi } from '../src/merchants/konga/webapi.ts';
import type { BrowserProvider } from '../src/browser/session.ts';
import { CommerceError } from '../src/core/errors.ts';

const context = { userId: 'user-one', city: 'Enugu', device: 'desktop' as const };
const itemId = 'konga:a1965-macbook-air-retina-13-inch-a1932-2019-laptop-battery-4397mah-7061854';

function api(product: unknown): KongaWebApi {
  return new KongaWebApi({
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { product } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
}

function provider(opened: { value: boolean }): BrowserProvider {
  return {
    async run() {
      opened.value = true;
      throw new Error('the product page should not open when the product field has a price');
    },
  };
}

const quote = {
  itemId,
  quantity: 1,
  mode: 'handoff' as const,
  delivery: {
    type: 'address' as const,
    address: { name: 'Ada', phone: '08000000000', street: '9 Ogui Road', city: 'Enugu', state: 'Enugu' },
  },
};

describe('Konga handoff quote', () => {
  it('prices from the product field and does not wait on the page', async () => {
    const opened = { value: false };
    const konga = new KongaAdapter({
      provider: provider(opened),
      api: api({
        sku: 7061854,
        name: 'MacBook Air battery',
        brand: 'Apple',
        price: 18500,
        special_price: 17500,
        url_key: 'a1965-macbook-air-retina-13-inch-a1932-2019-laptop-battery-4397mah-7061854',
        image_thumbnail: '',
        stock: { in_stock: true },
        seller: { name: 'Konga' },
      }),
    });
    const terms = await konga.quote(quote, context);
    assert.equal(opened.value, false);
    assert.equal(terms.mode, 'handoff');
    assert.equal(terms.title, 'MacBook Air battery');
    assert.deepEqual(terms.unitPrice, { currency: 'NGN', units: 1_750_000 });
    assert.equal(terms.totalIsFinal, false);
  });

  it('refuses a listing the product field says is gone, without opening the page', async () => {
    const opened = { value: false };
    const konga = new KongaAdapter({ provider: provider(opened), api: api(null) });
    await assert.rejects(
      () => konga.quote(quote, context),
      (error: unknown) => error instanceof CommerceError && error.code === 'not_found',
    );
    assert.equal(opened.value, false);
  });
});
