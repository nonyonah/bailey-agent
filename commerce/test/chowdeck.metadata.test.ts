/**
 * The document that names this client to a store like Chowdeck.
 *
 * Chowdeck reads a Client ID Metadata Document from the URL used as the client id,
 * so the route has to serve exactly that URL, as JSON, with no redirect — and it
 * has to say so plainly when the deployment has no public url to name itself by.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';

async function withApi<T>(publicUrl: string | undefined, run: (base: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-chowdeck-'));
  const store = new Store(path.join(directory, 'stores.db'));
  const api = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: 'test-salt-0123456789abcdef0123456789',
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: { currency: 'NGN', units: 5_000_000 },
      daily: { currency: 'NGN', units: 20_000_000 },
      weekly: { currency: 'NGN', units: 100_000_000 },
      monthly: { currency: 'NGN', units: 200_000_000 },
    }),
    ...(publicUrl ? { publicUrl } : {}),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    return await run(base);
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

describe('the client metadata document', async () => {
  it('names itself by the url it is served at, with a callback and no secret', async () => {
    await withApi('https://commerce.example', async (base) => {
      const response = await fetch(`${base}/oauth/client-metadata.json`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      const document = (await response.json()) as Record<string, unknown>;
      assert.equal(document.client_id, 'https://commerce.example/oauth/client-metadata.json');
      assert.deepEqual(document.redirect_uris, ['https://commerce.example/oauth/chowdeck/callback']);
      assert.equal(document.token_endpoint_auth_method, 'none');
      assert.deepEqual(document.grant_types, ['authorization_code', 'refresh_token']);
      assert.equal(document.application_type, 'web');
    });
  });

  it('refuses plainly when the deployment has no public url', async () => {
    await withApi(undefined, async (base) => {
      const response = await fetch(`${base}/oauth/client-metadata.json`);
      assert.equal(response.status, 404);
      const body = (await response.json()) as { error?: string; message?: string };
      assert.match(JSON.stringify(body), /public url/);
    });
  });
});
