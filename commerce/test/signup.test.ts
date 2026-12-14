/**
 * Sign-up: the one route a visitor can call without a key.
 *
 * It exists so a judge — or anyone handed the URL — can try the product without
 * emailing for credentials, so the test is as much about what it refuses as what
 * it mints: a closed deployment stays closed, and an open one hands out test-mode
 * keys slowly.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { createApiServer } from '../src/api/server.ts';
import { signupFromEnv } from '../src/config.ts';

const userSalt = 'test-salt-0123456789abcdef0123456789';
const approvalSecret = 'approval-secret-0123456789abcdef01234567';

async function withApi(signup: boolean, work: (baseUrl: string, store: Store) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'commerce-signup-'));
  const store = new Store(path.join(directory, 'commerce.db'));
  const api = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt,
    approvalSecret,
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000', 'NGN'),
      daily: parseMoney('200000', 'NGN'),
      weekly: parseMoney('500000', 'NGN'),
      monthly: parseMoney('1000000', 'NGN'),
    }),
    signup,
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    await work(baseUrl, store);
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const post = (baseUrl: string, route: string, body: unknown = {}) =>
  fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('a deployment that takes sign-ups', async () => {
  it('mints a test-mode key that works, and says what it can do', async () => {
    await withApi(true, async (baseUrl) => {
      const response = await post(baseUrl, '/v1/signup', { name: 'judge' });
      assert.equal(response.status, 201);
      const body = (await response.json()) as { api_key: string; test_mode: boolean; developer_id: string };
      assert.equal(body.test_mode, true);
      assert.match(body.api_key, /^bc_live_/);
      // The key authenticates: their own (empty) summary, not a 401.
      const summary = await fetch(`${baseUrl}/v1/usage/summary`, { headers: { 'x-api-key': body.api_key } });
      assert.equal(summary.status, 200);
    });
  });

  it('hands out three an hour from one address and then stops', async () => {
    await withApi(true, async (baseUrl) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        assert.equal((await post(baseUrl, '/v1/signup')).status, 201);
      }
      const refused = await post(baseUrl, '/v1/signup');
      assert.equal(refused.status, 429);
      const body = (await refused.json()) as { error: string };
      assert.equal(body.error, 'rate_limited');
    });
  });
});

describe('a deployment that does not', async () => {
  it('refuses in plain words rather than minting a key', async () => {
    await withApi(false, async (baseUrl) => {
      const response = await post(baseUrl, '/v1/signup');
      assert.equal(response.status, 403);
      const body = (await response.json()) as { message: string };
      assert.match(body.message, /sign-up is closed/);
    });
  });
});

describe('the sign-up default', async () => {
  it('follows the network unless the operator says otherwise', async () => {
    assert.equal(signupFromEnv({}, 'sepolia'), true);
    assert.equal(signupFromEnv({}, 'mainnet'), false);
    assert.equal(signupFromEnv({ COMMERCE_SIGNUP: 'on' }, 'mainnet'), true);
    assert.equal(signupFromEnv({ COMMERCE_SIGNUP: 'off' }, 'sepolia'), false);
  });
});
