/**
 * Channel3 as the discovery shelf: it finds the product and its store offers,
 * and every item it returns is a crossmint: link so the quote and the order
 * run through Crossmint Agent Checkouts on the store's own checkout.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Channel3Client } from '../src/merchants/channel3/client.ts';
import { Channel3Adapter, channel3Item } from '../src/merchants/channel3/adapter.ts';
import { parseCrossmintItemId } from '../src/merchants/crossmint/adapter.ts';

const CONTEXT = { userId: 'dev_1', city: 'Lagos', device: 'desktop' as const };

function fakeFetch(products: unknown) {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[key.toLowerCase()] = value;
    seen.push({ url, headers, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(JSON.stringify({ products }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { seen, impl };
}

const PRODUCTS = [
  {
    id: 'p_1',
    title: 'Anker 737 Power Bank',
    description: '140W power bank',
    images: ['https://m.media-amazon.com/images/I/anker.jpg'],
    offers: [
      { url: 'https://www.walmart.com/ip/anker-737', domain: 'walmart.com', price: { price: 129.99, currency: 'USD' }, availability: 'InStock' },
      { url: 'https://www.amazon.com/dp/B0ANKER', domain: 'amazon.com', price: { price: 99.95, currency: 'USD' }, availability: 'InStock' },
      { url: 'https://www.bestbuy.com/site/anker', domain: 'bestbuy.com', price: { price: 89.99, currency: 'USD' }, availability: 'OutOfStock' },
    ],
    variants: {
      options: [
        { name: 'Color', values: [{ label: 'Black', available: 'InStock' }, { label: 'White', available: 'OutOfStock' }] },
      ],
    },
  },
  {
    id: 'p_2',
    title: 'No Price Product',
    offers: [{ url: 'https://shop.example/item', price: { price: 10, currency: 'GBP' }, availability: 'InStock' }],
  },
];

describe('the Channel3 discovery shelf', () => {
  it('sends the search with its API key and maps offers to crossmint: item ids', async () => {
    const { seen, impl } = fakeFetch(PRODUCTS);
    const client = new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl });
    const adapter = new Channel3Adapter({ client });
    const found = await adapter.search({ query: 'anker power bank', limit: 5 }, CONTEXT);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, 'https://api.trychannel3.com/v1/search');
    assert.equal(seen[0]!.headers['x-api-key'], 'ch3_test_key');
    assert.equal(seen[0]!.headers['x-user-id'], 'dev_1');
    assert.deepEqual(seen[0]!.body, { query: 'anker power bank', limit: 5, config: { country: 'US', currency: 'USD' } });
    // One item: the GBP-only offer is not a price Bailey can quote.
    assert.equal(found.items.length, 1);
    const item = found.items[0]!;
    // In stock beats a cheaper out-of-stock listing; the cheapest in-stock offer wins.
    assert.equal(item.id, 'crossmint:https://www.amazon.com/dp/B0ANKER');
    assert.equal(parseCrossmintItemId(item.id).url, 'https://www.amazon.com/dp/B0ANKER');
    assert.equal(item.merchant, 'crossmint');
    assert.equal(item.price.currency, 'USD');
    assert.equal(item.price.units, 9995);
    assert.equal(item.title, 'Anker 737 Power Bank');
    assert.equal(item.image, 'https://m.media-amazon.com/images/I/anker.jpg');
    assert.equal(item.url, 'https://www.amazon.com/dp/B0ANKER');
  });

  it('says the shelf price is the lowest offer across sizes and the quote is the exact price', async () => {
    const { impl } = fakeFetch(PRODUCTS);
    const client = new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl });
    const adapter = new Channel3Adapter({ client });
    const found = await adapter.search({ query: 'anker power bank', limit: 5 }, CONTEXT);
    assert.equal(found.items.length, 1);
    assert.match(found.note ?? '', /lowest offer across/);
    assert.match(found.note ?? '', /quote the product link/i);
  });

  it('sends a market Channel3 supports, falling back to the US in dollars for Nigeria', async () => {
    const { seen, impl } = fakeFetch(PRODUCTS);
    const client = new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl });
    const adapter = new Channel3Adapter({ client });
    // Nigeria is not in Channel3's CountryCode list: search the US in dollars and
    // let the API convert the price to naira itself.
    await adapter.search({ query: 'anker power bank', limit: 5 }, { ...CONTEXT, country: 'NG', currency: 'NGN' });
    assert.deepEqual(seen[0]!.body, {
      query: 'anker power bank',
      limit: 5,
      config: { country: 'US', currency: 'USD' },
    });
    // A market it does support keeps its country, still priced in dollars.
    await adapter.search({ query: 'anker power bank', limit: 5 }, { ...CONTEXT, country: 'GB', currency: 'GBP' });
    assert.deepEqual(seen[1]!.body, {
      query: 'anker power bank',
      limit: 5,
      config: { country: 'GB', currency: 'USD' },
    });
  });

  it('reads an item from the last shelf with its variants', async () => {
    const { impl } = fakeFetch(PRODUCTS);
    const client = new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl });
    const adapter = new Channel3Adapter({ client });
    await adapter.search({ query: 'anker power bank', limit: 5 }, CONTEXT);
    const detail = await adapter.item('crossmint:https://www.amazon.com/dp/B0ANKER', CONTEXT);
    assert.equal(detail.merchant, 'crossmint');
    assert.equal(detail.variants.length, 2);
    assert.match(detail.variants[0]!.title, /Color: Black/);
    assert.equal(detail.variants[0]!.available, true);
    assert.equal(detail.variants[1]!.available, false);
    assert.equal(detail.variants[0]!.price.units, 9995);
    // The variant id is informational: no merchant prefix, so it is never quoted as an item id.
    assert.equal(/^(chowdeck|konga|jumia|supermart|cinema|opencommerce|crossmint):/i.test(detail.variants[0]!.id), false);
    assert.equal(detail.variants[0]!.id, 'Color=Black');
  });

  it('never compares offers in different currencies directly', () => {
    const item = channel3Item({
      title: 'Mixed currency',
      offers: [
        { url: 'https://shop.example/ngn', price: { price: 50000, currency: 'NGN' }, availability: 'InStock' },
        { url: 'https://shop.example/usd', price: { price: 100, currency: 'USD' }, availability: 'InStock' },
      ],
    });
    assert.ok(item);
    // USD is preferred (the API converts it at the market rate); the naira offer is not compared by raw units.
    assert.equal(item!.id, 'crossmint:https://shop.example/usd');
    assert.equal(item!.price.currency, 'USD');
    const nairaOnly = channel3Item({
      title: 'Naira only',
      offers: [
        { url: 'https://shop.example/ngn-1', price: { price: 50000, currency: 'NGN' }, availability: 'InStock' },
        { url: 'https://shop.example/ngn-2', price: { price: 45000, currency: 'NGN' }, availability: 'InStock' },
      ],
    });
    assert.equal(nairaOnly!.id, 'crossmint:https://shop.example/ngn-2');
    assert.equal(nairaOnly!.price.currency, 'NGN');
  });

  it('prefers an in-stock naira offer over an out-of-stock dollar one', () => {
    const item = channel3Item({
      title: 'Availability first',
      offers: [
        { url: 'https://shop.example/ngn', price: { price: 50000, currency: 'NGN' }, availability: 'InStock' },
        { url: 'https://shop.example/usd', price: { price: 89.99, currency: 'USD' }, availability: 'OutOfStock' },
      ],
    });
    assert.ok(item);
    assert.equal(item!.id, 'crossmint:https://shop.example/ngn');
    assert.equal(item!.price.currency, 'NGN');
    const preorder = channel3Item({
      title: 'Preorder loses to in stock',
      offers: [
        { url: 'https://shop.example/usd-pre', price: { price: 89.99, currency: 'USD' }, availability: 'PreOrder' },
        { url: 'https://shop.example/ngn-2', price: { price: 50000, currency: 'NGN' }, availability: 'InStock' },
      ],
    });
    assert.ok(preorder);
    assert.equal(preorder!.id, 'crossmint:https://shop.example/ngn-2');
  });

  it('keeps the raw shopper reference out of the Channel3 request', async () => {
    const { seen, impl } = fakeFetch(PRODUCTS);
    const adapter = new Channel3Adapter({ client: new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl }) });
    await adapter.search({ query: 'anker', limit: 5 }, { ...CONTEXT, userRef: 'ada@example.com' });
    assert.equal(seen[0]!.headers['x-user-id'], 'dev_1');
    assert.equal(seen[0]!.headers['x-conversation-id'], undefined);
    assert.equal(JSON.stringify(seen[0]!.headers).includes('ada@example.com'), false);
  });

  it('skips products with no offer in a currency Bailey can quote', () => {
    assert.equal(channel3Item(PRODUCTS[1] as never), null);
    assert.equal(channel3Item({ title: 'x', offers: [{ url: 'not a url', price: { price: 1, currency: 'USD' } }] }), null);
  });

  it('refuses to quote or place an order itself — the store checkout does that', async () => {
    const { impl } = fakeFetch(PRODUCTS);
    const adapter = new Channel3Adapter({ client: new Channel3Client({ apiKey: 'ch3_test_key', fetchImpl: impl }) });
    await assert.rejects(
      () => adapter.quote({ itemId: 'crossmint:https://www.amazon.com/dp/B0ANKER' } as never, CONTEXT),
      /quoted on the store/,
    );
    await assert.rejects(
      () => adapter.startOrder({ terms: { itemId: 'crossmint:https://www.amazon.com/dp/B0ANKER' } } as never, CONTEXT),
      /bought on the store/,
    );
  });

  it('refuses a missing API key up front', () => {
    assert.throws(() => new Channel3Client({ apiKey: '   ' }), /Channel3 API key/);
  });
});
