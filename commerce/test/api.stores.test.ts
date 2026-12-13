/**
 * Asking how a store can be reached, before promising anything.
 *
 * The route is the seam the chat uses: "can you buy from this?" gets an honest
 * answer — the protocol, an adapter we wrote, a browser, or no. A store that
 * serves pages must come back as the browser tier rather than as a refusal,
 * because that browser path is exactly what carries every store without a
 * protocol.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';

async function shop(routes: Record<string, { status?: number; type?: string; body?: string }>): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const route = routes[request.url ?? '/'];
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not_found"}');
      return;
    }
    response.writeHead(route.status ?? 200, { 'content-type': route.type ?? 'text/html; charset=utf-8' });
    response.end(route.body ?? '<!doctype html><title>shop</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function withApi<T>(run: (base: string, key: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-stores-'));
  const store = new Store(path.join(directory, 'stores.db'));
  const developer = await store.registerDeveloper({ name: 'stores', testMode: true });
  const api = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: 'test-salt-0123456789abcdef0123456789',
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: { currency: 'NGN', units: 5_000_000 }, daily: { currency: 'NGN', units: 20_000_000 }, weekly: { currency: 'NGN', units: 100_000_000 }, monthly: { currency: 'NGN', units: 200_000_000 } }),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    // The route has to exist before anything else is asserted about it; an
    // address it refuses still proves it is there.
    const response = await fetch(`${base}/v1/stores/resolve?store=x`, { headers: { 'x-api-key': developer.apiKey } });
    assert.notEqual(response.status, 404, 'the resolve route is not registered');
    return await run(base, developer.apiKey);
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

describe('asking the API how a store is reachable', () => {
  it('answers the browser tier for a store that only serves pages', async () => {
    const page = await shop({ '/': {}, '/products/kettle': {} });
    try {
      await withApi(async (base, key) => {
        const answered = await fetch(`${base}/v1/stores/resolve?store=${encodeURIComponent(`${page.origin}/products/kettle`)}`, { headers: { 'x-api-key': key } });
        const body = (await answered.json()) as { tier: string; store: { host: string; url?: string } };
        assert.equal(body.tier, 'browser');
        assert.equal(body.store.url, `${page.origin}/products/kettle`);
      });
    } finally {
      await page.close();
    }
  });

  it('refuses to guess when no store is named', async () => {
    await withApi(async (base) => {
      const answered = await fetch(`${base}/v1/stores/resolve`, { headers: { 'x-api-key': 'x' } });
      assert.equal(answered.status, 401);
    });
  });
});
