/**
 * Which way a store is reachable, decided before an intent is accepted.
 *
 * The order matters and is asserted here: a store that speaks UCP is taken at
 * its word, an adapter we wrote beats a generic browser, and a store that only
 * serves pages falls to the browser rather than being refused. Only a store that
 * answers nothing at all is unsupported, and it says so in words.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AdapterRegistry, type MerchantAdapter } from '../src/core/merchant.ts';
import { storeAddress, StoreResolver } from '../src/merchants/resolver.ts';

interface Site {
  readonly origin: string;
  readonly close: () => Promise<void>;
  readonly hits: string[];
}

async function site(routes: Record<string, { status?: number; type?: string; body?: string }>): Promise<Site> {
  const hits: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    hits.push(url);
    const route = routes[url];
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not_found"}');
      return;
    }
    response.writeHead(route.status ?? 200, { 'content-type': route.type ?? 'text/html; charset=utf-8' });
    response.end(route.body ?? '<!doctype html><title>store</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function adapter(id: string, allowlist: string[]): MerchantAdapter {
  const noop = async () => {
    throw new Error('not used in this test');
  };
  return { id, modes: ['browser'], rails: ['paystack'], allowlist, search: noop, item: noop, quote: noop, startOrder: noop, getStatus: async () => null } as unknown as MerchantAdapter;
}

describe('reading a store address', () => {
  it('accepts a bare host, with or without www', () => {
    assert.deepEqual(storeAddress('supermart.ng'), { origin: 'https://supermart.ng', host: 'supermart.ng' });
    assert.equal(storeAddress('www.supermart.ng').host, 'www.supermart.ng');
  });

  it('keeps the page a person named, because the browser needs it', () => {
    const named = storeAddress('https://www.supermart.ng/products/indomie?ref=chat');
    assert.equal(named.origin, 'https://www.supermart.ng');
    assert.equal(named.url, 'https://www.supermart.ng/products/indomie?ref=chat');
  });

  it('refuses anything that is not a web address', () => {
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', '', 'not a host']) {
      assert.throws(() => storeAddress(bad), /store/);
    }
  });
});

describe('choosing a way to reach a store', () => {
  it('takes a UCP store at its word, before anything else', async () => {
    const ucp = await site({
      '/.well-known/ucp': {
        type: 'application/json',
        body: JSON.stringify({ ucp: { version: '2026-08-25', services: [{ endpoint: '/api/ucp/mcp' }], capabilities: { 'dev.ucp.shopping.checkout': [] } } }),
      },
      '/': {},
    });
    try {
      const resolver = new StoreResolver({ adapters: new AdapterRegistry() });
      const reached = await resolver.resolve(ucp.origin);
      assert.equal(reached.tier, 'ucp');
      assert.equal(reached.ucp?.endpoint, `${ucp.origin}/api/ucp/mcp`);
    } finally {
      await ucp.close();
    }
  });

  it('drops to the browser when a store publishes nothing', async () => {
    const shop = await site({ '/': {} });
    try {
      const resolver = new StoreResolver();
      const reached = await resolver.resolve(shop.origin);
      assert.equal(reached.tier, 'browser');
      assert.equal(reached.reason, undefined);
    } finally {
      await shop.close();
    }
  });

  it('keeps the named page when the browser is the way in', async () => {
    const shop = await site({ '/': {}, '/products/kettle': {} });
    try {
      const reached = await new StoreResolver().resolve(`${shop.origin}/products/kettle`);
      assert.equal(reached.tier, 'browser');
      assert.equal(reached.url, `${shop.origin}/products/kettle`);
    } finally {
      await shop.close();
    }
  });

  it('prefers an adapter we wrote over driving the page', async () => {
    const shop = await site({ '/': {} });
    const origin = shop.origin;
    const host = new URL(origin).hostname;
    const adapters = new AdapterRegistry();
    adapters.register(adapter('shop', [host]));
    try {
      const reached = await new StoreResolver({ adapters }).resolve(origin);
      assert.equal(reached.tier, 'adapter');
      assert.equal(reached.adapter?.id, 'shop');
    } finally {
      await shop.close();
    }
  });

  it('still prefers UCP over an adapter, because the protocol is the newer path', async () => {
    const shop = await site({
      '/.well-known/ucp': { type: 'application/json', body: JSON.stringify({ ucp: { version: '2026-08-25', services: [{ endpoint: '/api/ucp/mcp' }] } }) },
      '/': {},
    });
    const adapters = new AdapterRegistry();
    adapters.register(adapter('shop', [new URL(shop.origin).hostname]));
    try {
      const reached = await new StoreResolver({ adapters }).resolve(shop.origin);
      assert.equal(reached.tier, 'ucp');
    } finally {
      await shop.close();
    }
  });

  it('says a store is unsupported only when it answers nothing a browser could drive', async () => {
    const api = await site({ '/': { type: 'application/json', body: '{"ok":true}' } });
    try {
      const reached = await new StoreResolver().resolve(api.origin);
      assert.equal(reached.tier, 'unsupported');
      assert.match(reached.reason ?? '', /person at the screen/);
    } finally {
      await api.close();
    }
  });

  it('reuses a profile answer instead of asking on every call', async () => {
    const shop = await site({ '/': {} });
    try {
      const resolver = new StoreResolver();
      await resolver.resolve(shop.origin);
      const after = shop.hits.filter((url) => url === '/.well-known/ucp').length;
      await resolver.resolve(shop.origin);
      const again = shop.hits.filter((url) => url === '/.well-known/ucp').length;
      assert.equal(again, after, 'a second call must not fetch the profile twice');
    } finally {
      await shop.close();
    }
  });
});
