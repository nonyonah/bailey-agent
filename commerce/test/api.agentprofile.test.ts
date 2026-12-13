/**
 * The profile a store fetches before it will take a call.
 *
 * A storefront checks more than the body: against the live Supermart endpoint our
 * profile was refused with `profile_malformed` for an invalid cache control, so
 * the headers are part of the contract. These checks keep that from regressing
 * silently, because the symptom would be a merchant falling back to the browser.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { AGENT_PROFILE_PATH } from '../src/merchants/ucp/profile.ts';

describe('the published agent profile', () => {
  it('answers with the document, a JSON content type and cache directives', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'bailey-profile-'));
    const store = new Store(path.join(directory, 'profile.db'));
    const api = createApiServer({
      store,
      registry: new AdapterRegistry(),
      userSalt: 'test-salt-0123456789abcdef0123456789',
      approvalSecret: 'a'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => ({ perOrder: { currency: 'NGN', units: 5_000_000 }, daily: { currency: 'NGN', units: 20_000_000 }, weekly: { currency: 'NGN', units: 100_000_000 }, monthly: { currency: 'NGN', units: 200_000_000 } }),
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    try {
      const response = await fetch(`${origin}${AGENT_PROFILE_PATH}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      const cache = response.headers.get('cache-control') ?? '';
      assert.ok(cache !== '', 'a storefront refuses a profile with no cache control');
      assert.match(cache, /max-age=\d+/);
      const body = (await response.json()) as { ucp?: { version?: string } };
      assert.match(body.ucp?.version ?? '', /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(await (await fetch(`${origin}/nope`)).status, 401);
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
