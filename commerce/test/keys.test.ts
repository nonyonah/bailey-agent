/**
 * Retiring an API key, and replacing one.
 *
 * A key is the whole of a caller's identity here, so the two things that matter
 * are that revoking it works immediately — the very next request is refused — and
 * that replacing it never leaves a window where both work or neither does.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { createApiServer } from '../src/api/server.ts';

let api: { base: string; close(): Promise<void> };
let store: Store;

before(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'commerce-keys-'));
  store = new Store(path.join(directory, 'keys.db'));
  const server = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: 'keys-salt-0123456789abcdef012345',
    approvalSecret: 'k'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000', 'NGN'),
      daily: parseMoney('200000', 'NGN'),
      weekly: parseMoney('500000', 'NGN'),
      monthly: parseMoney('1000000', 'NGN'),
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
});

/** A key that works, for the account this test is about. */
async function freshKey(): Promise<{ key: string; id: string }> {
  const developer = await store.registerDeveloper({ name: 'key-owner', testMode: true });
  return { key: developer.apiKey, id: developer.id };
}

const works = async (key: string): Promise<number> =>
  (await fetch(`${api.base}/v1/usage/summary`, { headers: { 'x-api-key': key } })).status;

const act = async (key: string, route: string): Promise<{ status: number; body: Record<string, any> }> => {
  const answered = await fetch(`${api.base}${route}`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  return { status: answered.status, body: (await answered.json()) as Record<string, any> };
};

describe('revoking an API key', () => {
  it('kills the key on the very next request, and says so plainly', async () => {
    const { key } = await freshKey();
    assert.equal(await works(key), 200);

    const revoked = await act(key, '/v1/keys/revoke');
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.revoked, true);
    assert.equal(revoked.body.already, false);
    assert.match(String(revoked.body.next_step), /no longer works/);

    assert.equal(await works(key), 401, 'the same key is refused from now on');
  });

  it('refuses to revoke anything when the caller has no key', async () => {
    const answered = await fetch(`${api.base}/v1/keys/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(answered.status, 401);
  });

  it('keeps the account\'s history behind the retired key', async () => {
    const { key, id } = await freshKey();
    await act(key, '/v1/keys/revoke');
    // The account still exists: it can be given a new key without forgetting what it did.
    const rotated = await store.rotateDeveloperKey(id);
    assert.equal(await works(rotated.apiKey), 200);
    assert.equal(await works(key), 401);
  });
});

describe('rotating an API key', () => {
  it('hands back a new key and retires the old one in the same breath', async () => {
    const { key } = await freshKey();
    const rotated = await act(key, '/v1/keys/rotate');
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    const replacement = String(rotated.body.api_key);
    assert.match(replacement, /^bc_live_/);
    assert.notEqual(replacement, key);
    assert.equal(rotated.body.replaced, true);
    assert.match(String(rotated.body.next_step), /shown once/);

    assert.equal(await works(key), 401, 'the old key is dead');
    assert.equal(await works(replacement), 200, 'the new key works');
  });

  it('can be rotated again, each time leaving one live key', async () => {
    const { key } = await freshKey();
    const first = (await act(key, '/v1/keys/rotate')).body.api_key as string;
    const second = (await act(first, '/v1/keys/rotate')).body.api_key as string;
    assert.notEqual(first, second);
    assert.equal(await works(first), 401);
    assert.equal(await works(second), 200);
  });
});
