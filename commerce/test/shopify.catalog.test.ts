/**
 * Shopify's Global Catalog as a discovery shelf beside Channel3: it finds
 * products across Shopify merchants and every item it returns is a
 * crossmint:<url> link, so Crossmint Agent Checkouts quotes and buys it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyCatalogClient } from '../src/merchants/shopify/catalog.ts';
import { ShopifyCatalogAdapter, shopifyItem } from '../src/merchants/shopify/adapter.ts';
import { combinedCatalogue } from '../src/merchants/catalogue.ts';
import { parseCrossmintItemId } from '../src/merchants/crossmint/adapter.ts';
import type { SearchResult } from '../src/core/merchant.ts';

const CONTEXT = { userId: 'dev_1', city: 'Lagos', device: 'desktop' as const, country: 'NG', currency: 'NGN' };
const PROFILE = 'https://bailey.test/.well-known/agent.json';

const PRODUCTS = [
  {
    id: 'gid://shopify/p/7f3a2b8c1d9e',
    handle: 'trail-runner-pro',
    title: 'Trail Runner Pro',
    description: { plain: 'Lightweight trail running shoe' },
    price_range: { min: { amount: 5999, currency: 'USD' }, max: { amount: 5999, currency: 'USD' } },
    media: [{ type: 'image', url: 'https://cdn.shopify.com/trail.jpg' }],
    options: [
      { name: 'Size', values: [{ label: '8' }, { label: '9' }] },
      { name: 'Color', values: [{ label: 'Black' }] },
    ],
    variants: [
      {
        id: 'gid://shopify/ProductVariant/111',
        title: 'Trail Runner Pro - 8 / Black',
        price: { amount: 5999, currency: 'USD' },
        url: 'https://example-running.myshopify.com/products/trail-runner-pro?variant=111',
        checkout_url: 'https://example-running.myshopify.com/buy/111:1',
        availability: { available: false },
      },
      {
        id: 'gid://shopify/ProductVariant/222',
        title: 'Trail Runner Pro - 9 / Black',
        price: { amount: 6499, currency: 'USD' },
        url: 'https://example-running.myshopify.com/products/trail-runner-pro?variant=222',
        availability: { available: true },
      },
    ],
  },
  {
    id: 'gid://shopify/p/eur-only',
    title: 'Euro Only Jacket',
    variants: [
      {
        id: 'gid://shopify/ProductVariant/333',
        price: { amount: 12000, currency: 'EUR' },
        url: 'https://euro.example/products/jacket',
        availability: { available: true },
      },
    ],
  },
  {
    id: 'gid://shopify/p/no-url',
    title: 'No Link Product',
    variants: [{ id: 'gid://shopify/ProductVariant/444', price: { amount: 1000, currency: 'USD' }, availability: { available: true } }],
  },
];

function fakeFetch(products: unknown) {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { structuredContent: { products }, content: [{ type: 'text', text: JSON.stringify({ products }) }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  return { seen, impl };
}

describe('the Shopify Global Catalog discovery shelf', () => {
  it('sends search_catalog with the agent profile, country and currency, and maps products to crossmint: links', async () => {
    const { seen, impl } = fakeFetch(PRODUCTS);
    const client = new ShopifyCatalogClient({ agentProfile: PROFILE, fetchImpl: impl });
    const adapter = new ShopifyCatalogAdapter({ client });
    const found = await adapter.search({ query: 'trail running shoes', limit: 5 }, CONTEXT);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, 'https://catalog.shopify.com/api/ucp/mcp');
    const body = seen[0]!.body as {
      jsonrpc: string;
      method: string;
      params: { name: string; arguments: { meta: Record<string, unknown>; catalog: Record<string, unknown> } };
    };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.method, 'tools/call');
    assert.equal(body.params.name, 'search_catalog');
    assert.deepEqual(body.params.arguments.meta, { 'ucp-agent': { profile: PROFILE } });
    assert.deepEqual(body.params.arguments.catalog, {
      query: 'trail running shoes',
      context: { address_country: 'NG', currency: 'NGN' },
      filters: { available: true, ships_to: { country: 'NG' } },
      pagination: { limit: 5 },
    });
    // One item: the EUR-only and no-link products are not prices Bailey can quote.
    assert.equal(found.items.length, 1);
    const item = found.items[0]!;
    // The available variant wins over the cheaper unavailable one.
    assert.equal(item.id, 'crossmint:https://example-running.myshopify.com/products/trail-runner-pro?variant=222');
    assert.equal(parseCrossmintItemId(item.id).url, 'https://example-running.myshopify.com/products/trail-runner-pro?variant=222');
    assert.equal(item.merchant, 'crossmint');
    assert.deepEqual(item.price, { currency: 'USD', units: 6499 });
    assert.equal(item.title, 'Trail Runner Pro');
    assert.equal(item.image, 'https://cdn.shopify.com/trail.jpg');
    assert.equal(item.url, 'https://example-running.myshopify.com/products/trail-runner-pro?variant=222');
  });

  it('reads an item from the last shelf with its options as variants', async () => {
    const { impl } = fakeFetch(PRODUCTS);
    const client = new ShopifyCatalogClient({ agentProfile: PROFILE, fetchImpl: impl });
    const adapter = new ShopifyCatalogAdapter({ client });
    await adapter.search({ query: 'trail running shoes', limit: 5 }, CONTEXT);
    const detail = await adapter.item('crossmint:https://example-running.myshopify.com/products/trail-runner-pro?variant=222', CONTEXT);
    assert.equal(detail.merchant, 'crossmint');
    assert.equal(detail.variants.length, 3);
    assert.equal(detail.variants[0]!.title, 'Size: 8');
    assert.equal(detail.variants[0]!.id, 'Size=8');
    assert.equal(/^(chowdeck|konga|supermart|cinema|opencommerce|crossmint):/i.test(detail.variants[0]!.id), false);
  });

  it('never quotes or orders itself: the store’s own checkout does', async () => {
    const { impl } = fakeFetch(PRODUCTS);
    const client = new ShopifyCatalogClient({ agentProfile: PROFILE, fetchImpl: impl });
    const adapter = new ShopifyCatalogAdapter({ client });
    const item = shopifyItem(PRODUCTS[0] as never);
    assert.ok(item);
    await assert.rejects(
      adapter.quote(
        { itemId: item.id, quantity: 1, mode: 'handoff', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
        CONTEXT,
      ),
      (error: Error & { code?: string }) => error.code === 'merchant_unsupported',
    );
    await assert.rejects(
      adapter.startOrder(
        {
          terms: {
            merchant: 'crossmint', itemId: item.id, title: 'Trail Runner Pro', quantity: 1,
            unitPrice: { currency: 'USD', units: 6499 }, subtotal: { currency: 'USD', units: 6499 },
            fees: { delivery: { currency: 'USD', units: 0 }, service: { currency: 'USD', units: 0 }, other: [] },
            total: { currency: 'USD', units: 6499 }, totalIsFinal: false, paymentMethod: 'merchant_checkout',
            mode: 'handoff', delivery: { summary: 'Lagos, Lagos', targetHash: 'h'.repeat(43) },
            createdAt: Date.now(), expiresAt: Date.now() + 60_000,
          },
          approvalUrl: 'https://review.invalid/#proposal=one',
          maxSpend: { currency: 'USD', units: 6499 },
          userRefHash: 'u_hash',
        },
        CONTEXT,
      ),
      (error: Error & { code?: string }) => error.code === 'merchant_unsupported',
    );
  });

  it('refuses a non-https agent profile', () => {
    assert.throws(() => new ShopifyCatalogClient({ agentProfile: 'http://bailey.test/.well-known/agent.json' }), /https URI/);
  });
});

describe('several discovery shelves behind one catalogue', () => {
  const result = (items: SearchResult['items'], extra: Partial<SearchResult> = {}): SearchResult => ({ items, cached: false, ...extra });
  const item = (url: string, title: string) => ({
    id: `crossmint:${url}`,
    merchant: 'crossmint',
    title,
    price: { currency: 'USD' as const, units: 1000 },
    image: '',
    url,
  });

  it('merges Channel3 and Shopify, keeps one copy of a link both found, and respects the limit', async () => {
    const channel3 = async () => result([item('https://a.test/1', 'A'), item('https://shared.test/x', 'Shared')]);
    const shopify = async () => result([item('https://shared.test/x', 'Shared'), item('https://b.test/2', 'B'), item('https://c.test/3', 'C')]);
    const catalogue = combinedCatalogue([channel3, shopify]);
    const found = await catalogue({ query: 'shoes', limit: 3 }, CONTEXT);
    assert.deepEqual(found.items.map((entry) => entry.url), ['https://a.test/1', 'https://shared.test/x', 'https://b.test/2']);
  });

  it('keeps a shelf’s note beside its items, so a lowest-price caveat reaches the caller', async () => {
    const channel3 = async () => ({ ...result([item('https://a.test/1', 'A')]), note: 'The price is the lowest offer across sizes.' });
    const shopify = async () => result([item('https://b.test/2', 'B')]);
    const found = await combinedCatalogue([channel3, shopify])({ query: 'shoes', limit: 5 }, CONTEXT);
    assert.equal(found.items.length, 2);
    assert.equal(found.note, 'The price is the lowest offer across sizes.');
  });

  it('answers with the shelf that worked when the other fails', async () => {
    const failing = async (): Promise<SearchResult> => {
      throw new Error('Channel3 did not answer in time');
    };
    const shopify = async () => result([item('https://b.test/2', 'B')]);
    const found = await combinedCatalogue([failing, shopify])({ query: 'shoes', limit: 5 }, CONTEXT);
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0]!.url, 'https://b.test/2');
  });

  it('throws when no shelf answered', async () => {
    const failing = async (): Promise<SearchResult> => {
      throw new Error('down');
    };
    await assert.rejects(combinedCatalogue([failing])({ query: 'shoes', limit: 5 }, CONTEXT), /down/);
  });
});
