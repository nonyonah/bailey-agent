/**
 * The MCP Apps view: the cards a host renders for Bailey's results.
 *
 * The text result stays what the model reads; the view gets the same answer as
 * structured data, with the store links the model does not need, so a search
 * becomes cards with images, a card opens the product with its variants, and
 * the cart and payment steps happen in the same view.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createMcpHttp } from '../src/mcp/http.ts';
import { createToolHandlers } from '../src/mcp/tools.ts';
import { BAILEY_UI_CSP, BAILEY_UI_HTML, BAILEY_UI_MIME, BAILEY_UI_TOOLS, BAILEY_UI_URI } from '../src/mcp/apps.ts';

/** A stand-in for Clerk's published keys, so a real signed token can be checked. */
async function jwksServer(): Promise<{ issuer: string; sign: (claims: Record<string, unknown>, options?: { audience?: string }) => Promise<string>; close: () => Promise<void> }> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  let server: Server | null = null;
  await new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/jwks.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server!.address() as AddressInfo).port;
  const issuer = `http://127.0.0.1:${port}`;
  return {
    issuer,
    async sign(claims, options = {}) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(issuer)
        .setSubject(String(claims.sub ?? 'user_test'))
        .setIssuedAt()
        .setExpirationTime('10m')
        .setAudience(options.audience ?? 'http://127.0.0.1:9/mcp')
        .sign(privateKey);
    },
    close: () => new Promise((resolve) => server?.close(() => resolve())),
  };
}

async function serve(handler: ReturnType<typeof createMcpHttp>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    handler.handle(req, res).then((claimed) => {
      if (!claimed) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** The JSON-RPC answer, whether the endpoint sent plain JSON or an SSE frame. */
function rpcBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
  const data = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line !== '');
  for (let i = data.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(data[i]!) as Record<string, unknown>;
    } catch {
      // keep looking for the frame that carries the result
    }
  }
  throw new Error(`no JSON-RPC body in: ${trimmed.slice(0, 200)}`);
}

const SEARCH_ITEMS = [
  {
    id: 'chowdeck:101',
    merchant: 'chowdeck',
    title: 'Ofada Rice 5kg',
    price: { amount: '15236.95', currency: 'NGN' },
    image: 'https://cdn.chowdeck.com/rice.jpg',
    url: 'https://chowdeck.com/item/101',
  },
  {
    id: 'crossmint:https://www.amazon.com/dp/B000',
    merchant: 'crossmint',
    title: 'Anker USB-C Cable',
    price: { amount: '12.99', currency: 'USD' },
    image: 'https://m.media-amazon.com/images/I/cable.jpg',
    url: 'https://www.amazon.com/dp/B000',
  },
];

describe('the MCP Apps view', () => {
  it('is one HTML resource that speaks the MCP Apps protocol', () => {
    assert.equal(BAILEY_UI_URI, 'ui://bailey/shop.html');
    assert.equal(BAILEY_UI_MIME, 'text/html;profile=mcp-app');
    assert.ok(Array.isArray(BAILEY_UI_CSP.resourceDomains) && BAILEY_UI_CSP.resourceDomains.length > 0);
    for (const host of ['jumia', 'konga', 'chowdeck', 'supermart', 'amazon', 'walmart']) {
      assert.ok(BAILEY_UI_CSP.resourceDomains.some((domain) => domain.includes(host)), `images from ${host} are allowed`);
    }
    for (const method of [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
      'ui/notifications/tool-cancelled',
      'ui/notifications/host-context-changed',
      'ui/resource-teardown',
      'ui/open-link',
      'ui/update-model-context',
      'ui/notifications/size-changed',
      'tools/call',
    ]) {
      assert.ok(BAILEY_UI_HTML.includes(method), `the view speaks ${method}`);
    }
    // The script has to parse before any host can run it.
    const script = BAILEY_UI_HTML.match(/<script>([\s\S]*)<\/script>/);
    assert.ok(script, 'the view carries its script');
    assert.doesNotThrow(() => new Function(script![1]!));
    // The card tools are the ones the view renders; the rest stay plain results.
    for (const tool of ['search', 'item', 'quote', 'buy', 'status', 'list_stocks', 'buy_stock', 'vault_status', 'store_login']) {
      assert.ok(BAILEY_UI_TOOLS.has(tool), `${tool} renders in the view`);
    }
    assert.equal(BAILEY_UI_TOOLS.has('pay_rail'), false);
  });

  it('hands the view the full items with their store links while the model reads the list without them', async () => {
    const client = {
      async search() {
        return { items: SEARCH_ITEMS, cached: false, merchant: 'chowdeck' };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client });
    const result = await handlers.search({ query: 'rice' });
    assert.notEqual(result.isError, true);
    const structured = result.structuredContent as { items: Array<Record<string, unknown>> };
    assert.ok(structured, 'search carries structuredContent');
    assert.equal(structured.items.length, 2);
    assert.equal(structured.items[0]!.url, 'https://chowdeck.com/item/101');
    assert.equal(structured.items[0]!.image, 'https://cdn.chowdeck.com/rice.jpg');
    assert.equal(structured.items[1]!.merchant, 'crossmint');
    // The model's text keeps the list without store links, as before.
    const text = JSON.parse(result.content[0]!.text) as { items: Array<Record<string, unknown>> };
    assert.equal(text.items[0]!.url, undefined);
    assert.equal(text.items[0]!.title, 'Ofada Rice 5kg');
  });

  it('reads an item’s variants and add-ons for the picker', async () => {
    const seen: string[] = [];
    const client = {
      async item(id: string) {
        seen.push(id);
        return {
          id,
          merchant: 'chowdeck',
          title: 'Ofada Rice 5kg',
          price: { amount: '15236.95', currency: 'NGN' },
          image: 'https://cdn.chowdeck.com/rice.jpg',
          url: 'https://chowdeck.com/item/101',
          variants: [
            { id: 'chowdeck:101:1kg', title: '1kg', price: { amount: '3500.00', currency: 'NGN' }, available: true },
            { id: 'chowdeck:101:5kg', title: '5kg', price: { amount: '15236.95', currency: 'NGN' }, available: false },
          ],
          add_ons: [{ id: 'chowdeck:101:bag', title: 'Bag', price: { amount: '200.00', currency: 'NGN' } }],
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client });
    const result = await handlers.item({ item_id: 'chowdeck:101' });
    assert.notEqual(result.isError, true);
    assert.deepEqual(seen, ['chowdeck:101']);
    const structured = result.structuredContent as { variants: Array<{ id: string; available: boolean }>; add_ons: unknown[]; next_step: string };
    assert.equal(structured.variants.length, 2);
    assert.equal(structured.variants[1]!.available, false);
    assert.equal(structured.add_ons.length, 1);
    assert.match(structured.next_step, /variant/);
  });

  it('does not tell the model to quote a store-local variant token as an item id', async () => {
    const client = {
      async item(id: string) {
        return {
          id,
          merchant: 'jumia',
          title: 'Ankara Dress',
          price: { amount: '12000.00', currency: 'NGN' },
          image: '',
          url: 'https://www.jumia.com.ng/ankara-dress.html',
          variants: [{ id: 'v1', title: 'Blue', price: { amount: '12000.00', currency: 'NGN' }, available: true }],
          add_ons: [],
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client });
    const result = await handlers.item({ item_id: 'jumia:abc' });
    assert.notEqual(result.isError, true);
    const structured = result.structuredContent as { next_step: string };
    assert.match(structured.next_step, /quote the item id as it is/);
    assert.doesNotMatch(structured.next_step, /quote the variant id/);
  });

  it('gives every object result structuredContent for the view', async () => {
    const client = {
      async vaultCard() {
        return { linked: true, user_id: 'user_1', cards: [] };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client });
    const result = await handlers.vaultStatus({ user_ref: 'u_1' });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, { linked: true, user_id: 'user_1', cards: [] });
  });
});

describe('the remote MCP endpoint with the view', async () => {
  it('publishes the view resource and points the card tools at it', async () => {
    const api = createServer((req, res) => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/v1/search') {
        return send(200, { items: SEARCH_ITEMS, cached: false, merchant: 'chowdeck' });
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/items/')) {
        return send(200, {
          id: decodeURIComponent(req.url.slice('/v1/items/'.length)),
          merchant: 'chowdeck',
          title: 'Ofada Rice 5kg',
          price: { amount: '15236.95', currency: 'NGN' },
          image: 'https://cdn.chowdeck.com/rice.jpg',
          url: 'https://chowdeck.com/item/101',
          variants: [{ id: 'chowdeck:101:1kg', title: '1kg', price: { amount: '3500.00', currency: 'NGN' }, available: true }],
          add_ons: [],
        });
      }
      return send(404, { error: 'not_found' });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl,
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const token = await keys.sign({ sub: 'user_abc' }, { audience: 'https://mcp.bailey.test/mcp' });
      const call = async (id: number, method: string, params: Record<string, unknown>) => {
        const response = await fetch(`${endpoint.url}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        assert.equal(response.status, 200, `${method} answered`);
        return rpcBody(await response.text());
      };
      const init = await call(1, 'initialize', {
        protocolVersion: '2026-07-28',
        capabilities: {},
        clientInfo: { name: 'claude', version: '1' },
      });
      assert.ok(init.result, 'initialize answered');

      const resources = await call(2, 'resources/list', {});
      const listed = (resources.result as { resources: Array<Record<string, unknown>> }).resources;
      const view = listed.find((resource) => resource.uri === BAILEY_UI_URI);
      assert.ok(view, 'the view is listed as a resource');
      assert.equal(view!.mimeType, BAILEY_UI_MIME);
      const csp = (view!._meta as { ui?: { csp?: { resourceDomains?: string[] } } }).ui?.csp;
      assert.ok(csp?.resourceDomains?.some((domain) => domain.includes('jumia')), 'the resource carries its image CSP');

      const read = await call(3, 'resources/read', { uri: BAILEY_UI_URI });
      const contents = (read.result as { contents: Array<Record<string, unknown>> }).contents;
      assert.equal(contents[0]!.mimeType, BAILEY_UI_MIME);
      assert.equal(contents[0]!.text, BAILEY_UI_HTML);
      assert.ok((contents[0]!._meta as { ui?: { csp?: unknown } }).ui?.csp, 'the contents carry the CSP too');

      const tools = await call(4, 'tools/list', {});
      const toolList = (tools.result as { tools: Array<Record<string, unknown>> }).tools;
      const search = toolList.find((tool) => tool.name === 'search');
      const item = toolList.find((tool) => tool.name === 'item');
      const payRail = toolList.find((tool) => tool.name === 'pay_rail');
      assert.ok(search, 'search is listed');
      assert.ok(item, 'item is listed');
      assert.deepEqual((search!._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri, BAILEY_UI_URI);
      assert.deepEqual((item!._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri, BAILEY_UI_URI);
      assert.equal((payRail!._meta as { ui?: unknown } | undefined)?.ui, undefined, 'a plain tool has no view');

      const searched = await call(5, 'tools/call', { name: 'search', arguments: { query: 'rice' } });
      const searchResult = searched.result as { structuredContent?: { items: Array<Record<string, unknown>> }; content: Array<{ text: string }> };
      assert.ok(searchResult.structuredContent, 'the call carries structuredContent');
      assert.equal(searchResult.structuredContent!.items[0]!.url, 'https://chowdeck.com/item/101');
      assert.equal(searchResult.structuredContent!.items[1]!.image, 'https://m.media-amazon.com/images/I/cable.jpg');
      assert.equal((JSON.parse(searchResult.content[0]!.text) as { items: Array<Record<string, unknown>> }).items[0]!.url, undefined);

      const detailed = await call(6, 'tools/call', { name: 'item', arguments: { item_id: 'chowdeck:101' } });
      const itemResult = detailed.result as { structuredContent?: { variants: Array<{ id: string }> } };
      assert.ok(itemResult.structuredContent, 'the item call carries structuredContent');
      assert.equal(itemResult.structuredContent!.variants[0]!.id, 'chowdeck:101:1kg');
    } finally {
      await endpoint.close();
      await keys.close();
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  });
});
