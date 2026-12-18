/**
 * Chowdeck search over a fake server, where the interesting case is a query that
 * names no product: "groceries" matches shops, not shelves, so the products list
 * comes back empty while the shops do not. The adapter asks those shops what they
 * sell instead of reporting a bare nothing — and when the store truly matched
 * nothing, it says what to search instead.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { ChowdeckAdapter } from '../src/merchants/chowdeck/adapter.ts';

let server: Server;
let endpoint: string;
/** What search_products answers with, per test. */
let searchData: unknown[] = [];
/** What get_vendor_catalog answers with, keyed by vendor id. */
let catalogue: Record<number, unknown[]> = {};
/** The vendors whose catalogue was asked for, in order. */
let catalogued: number[] = [];

const context = { userId: 'user-hash-1', city: 'Enugu', device: 'desktop' as const };

function tool(result: unknown) {
  return { result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
}

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'DELETE') {
        response.writeHead(204);
        return response.end();
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const send = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_1' });
        response.end(JSON.stringify(body));
      };
      if (message.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202);
        return response.end();
      }
      const name = message.params?.name;
      const reply = (result: unknown) => send({ jsonrpc: '2.0', id: message.id, ...tool(result) });

      if (name === 'get_saved_addresses') {
        return reply({ status: 'success', data: [{ id: 190644, pretty_name: 'Independence Layout, Enugu', city: 'Enugu', state: 'Enugu' }] });
      }
      if (name === 'search_products') {
        return reply({ status: 'success', data: searchData });
      }
      if (name === 'get_vendor_catalog') {
        const vendorId = Number(message.params?.arguments?.vendor_id);
        catalogued.push(vendorId);
        return reply({ status: 'success', data: catalogue[vendorId] ?? [] });
      }
      return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no ${name}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Chowdeck server did not start');
  endpoint = `http://127.0.0.1:${address.port}/mcp`;
});

beforeEach(() => {
  searchData = [];
  catalogue = {};
  catalogued = [];
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter() {
  return new ChowdeckAdapter({
    endpoint,
    mcp: true,
    tokens: () => Promise.resolve({
      accessToken: 'access-1',
      refreshToken: null,
      expiresAt: Date.now() + 3_600_000,
      scope: null,
      resource: endpoint,
    }),
  });
}

describe('chowdeck search', async () => {
  it('asks the shops a category word matched what they sell', async () => {
    searchData = [
      { id: 7, name: 'Green Basket Groceries', slug: 'green-basket', currency: 'NGN', logo_url: 'https://files.example/green.png', products: [] },
    ];
    catalogue = {
      7: [
        { id: 70, name: 'Tomatoes (1kg)', price: 120000, currency: 'NGN', images: [{ path: 'https://files.example/tomatoes.png' }] },
        { id: 71, name: 'Brown eggs (12)', price: 350000, currency: 'NGN' },
      ],
    };

    const found = await adapter().search({ query: 'groceries', limit: 5 }, context);

    assert.deepEqual(catalogued, [7]);
    assert.equal(found.items.length, 2);
    const [tomatoes, eggs] = found.items;
    assert.ok(tomatoes);
    assert.equal(tomatoes.id, 'chowdeck:7:70');
    assert.equal(tomatoes.title, 'Tomatoes (1kg)');
    assert.deepEqual(tomatoes.price, { currency: 'NGN', units: 120_000 });
    assert.equal(tomatoes.image, 'https://files.example/tomatoes.png');
    assert.equal(tomatoes.url, 'https://chowdeck.com/green-basket');
    assert.ok(eggs);
    assert.equal(eggs.image, 'https://files.example/green.png');
  });

  it('asks no more than three shops, and stops once the shelf is full', async () => {
    searchData = [1, 2, 3, 4, 5].map((id) => ({ id, name: `Shop ${id}`, slug: `shop-${id}`, currency: 'NGN', products: [] }));
    catalogue = {
      1: [{ id: 10, name: 'Rice 5kg', price: 500000, currency: 'NGN' }],
      2: [{ id: 20, name: 'Milk 1L', price: 180000, currency: 'NGN' }],
      3: [{ id: 30, name: 'Bread', price: 90000, currency: 'NGN' }],
    };

    const found = await adapter().search({ query: 'groceries', limit: 10 }, context);

    assert.deepEqual(catalogued, [1, 2, 3]);
    assert.deepEqual(found.items.map((item) => item.title), ['Rice 5kg', 'Milk 1L', 'Bread']);
  });

  it('keeps a priced product the store already matched', async () => {
    searchData = [{
      id: 9,
      name: 'Ashabi pepper rice',
      slug: 'ashabi',
      currency: 'NGN',
      products: [{ id: 90, name: 'Pepper rice', price: 450000, currency: 'NGN' }],
    }];

    const found = await adapter().search({ query: 'rice', limit: 5 }, context);

    assert.deepEqual(catalogued, []);
    assert.deepEqual(found.items.map((item) => item.id), ['chowdeck:9:90']);
  });

  it('says what to search when the store matched nothing', async () => {
    searchData = [];

    await assert.rejects(
      () => adapter().search({ query: 'groceries for the week', limit: 5 }, context),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'not_found');
        assert.match(refused.message ?? '', /matches product names/);
        assert.match(refused.message ?? '', /rice, milk, tomatoes/);
        return true;
      },
    );
    assert.deepEqual(catalogued, []);
  });
});
