import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { searchSupermart } from '../src/merchants/supermart/search.ts';

const answer = (products: unknown[]) =>
  new Response(JSON.stringify({ resources: { results: { products } } }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('searching Supermart', async () => {
  it('reads the shop’s own catalogue answer, with the page’s price and handle', async () => {
    let asked = '';
    const fetchImpl = (async (input: string | URL | Request) => {
      asked = String(input);
      return answer([
        { title: 'Carry Go Value Hamper', url: '/products/carry-go-value-hamper?_pos=1&_ss=e', price: '18000.00', image: 'https://cdn.shopify.com/x.jpg', handle: 'carry-go-value-hamper' },
      ]);
    }) as unknown as typeof fetch;

    const result = await searchSupermart('hamper', 3, fetchImpl);
    assert.match(asked, /search\/suggest\.json/);
    assert.match(asked, /q=hamper/);
    assert.equal(result.items.length, 1);
    const item = result.items[0]!;
    assert.equal(item.id, 'supermart:carry-go-value-hamper');
    assert.equal(item.merchant, 'supermart');
    assert.equal(item.price.currency, 'NGN');
    assert.equal(item.price.units, 1800000);
    assert.equal(item.url, 'https://www.supermart.ng/products/carry-go-value-hamper?_pos=1&_ss=e');
  });

  it('skips a hit whose price is not one number instead of inventing a range', async () => {
    const fetchImpl = (async () => answer([
      { title: 'Range item', url: '/products/range-item', price: '18000.00 - 25000.00', handle: 'range-item' },
      { title: 'Plain item', url: '/products/plain-item', price: '5000.00', handle: 'plain-item' },
    ])) as unknown as typeof fetch;
    const result = await searchSupermart('x', 5, fetchImpl);
    assert.deepEqual(result.items.map((item) => item.id), ['supermart:plain-item']);
  });

  it('names a bot challenge as one, not as a missing page', async () => {
    const fetchImpl = (async () => new Response('Just a moment...', { status: 403, headers: { 'cf-mitigated': 'challenge' } })) as unknown as typeof fetch;
    await assert.rejects(() => searchSupermart('x', 5, fetchImpl), (error: { code?: string; message?: string }) => {
      assert.equal(error.code, 'merchant_blocked');
      assert.match(String(error.message), /bot challenge/);
      return true;
    });
  });

  it('refuses an answer that is not the catalogue', async () => {
    const fetchImpl = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(() => searchSupermart('x', 5, fetchImpl), (error: { code?: string }) => {
      assert.equal(error.code, 'store_unavailable');
      return true;
    });
  });
});
