import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry, MemorySearchCache, type MerchantAdapter } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { AgentcardVaultSessions, VaultUserStore } from '../src/payments/vaultsession.ts';

const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

/** Stands in for Agentcard: a token call, a session, and a session that starts unlinked. */
function fakeAgentcard(state: { userId: string | null }) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'tok_test', expires_in: 3600 }), { status: 200 });
    }
    if (url.endsWith('/vault_sessions') && init?.method === 'POST') {
      return new Response(JSON.stringify({
        id: 'vs_test1234567890', url: 'https://vault.agentcard.sh/v?vs=test',
        poll_interval: 3, expires_at: '2026-12-08T00:00:00Z', test_mode: true,
      }), { status: 201 });
    }
    if (url.includes('/vault_sessions/vs_test1234567890')) {
      return new Response(JSON.stringify({
        id: 'vs_test1234567890', user_id: state.userId, test_mode: true,
        expires_at: '2026-12-08T00:00:00Z',
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected call' } }), { status: 400 });
  }) as typeof fetch;
}

describe('vault sessions', () => {
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let key: string;
  let store: Store;
  let directory: string;
  const state = { userId: null as string | null };

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-vaultsession-'));
    store = new Store(path.join(directory, 'commerce.db'));
    key = (await store.registerDeveloper({ name: 'Vault Co', testMode: true })).apiKey;
    const registry = new AdapterRegistry();
    registry.register({
      id: 'jumia', modes: ['handoff'], rails: ['bank_transfer'], allowlist: ['jumia.com.ng'],
      async search() { return { items: [], cached: false }; },
      async item() { throw new Error('not used'); },
      async quote() { throw new Error('not used'); },
      async startOrder() { throw new Error('not used'); },
      async getStatus() { return null; },
    } satisfies MerchantAdapter & { cache?: MemorySearchCache });
    api = createApiServer({
      store, registry, userSalt: 'v'.repeat(32), approvalSecret: 'v'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test', caps: () => caps,
      vaultSessions: new AgentcardVaultSessions('id', 'secret', fakeAgentcard(state)),
      vaultUsers: new VaultUserStore(path.join(directory, 'sessions')),
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const auth = { 'content-type': 'application/json' };

  it('hands back a link and nothing about the card', async () => {
    const response = await fetch(`${baseUrl}/v1/vault/session`, { method: 'POST', headers: { ...auth, 'x-api-key': key }, body: '{}' });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { url: string; id: string; test_mode: boolean };
    assert.match(body.url, /^https:\/\/vault\.agentcard\.sh\//);
    assert.equal(body.id, 'vs_test1234567890');
    assert.equal(body.test_mode, true);
    assert.equal(JSON.stringify(body).includes('card_number'), false);
  });

  it('reports unlinked until the person stores a card, then remembers the user', async () => {
    let status = (await (await fetch(`${baseUrl}/v1/vault/session/vs_test1234567890`, { headers: { 'x-api-key': key } })).json()) as { linked: boolean };
    assert.equal(status.linked, false);

    state.userId = 'usr_test123456';
    const linked = (await (await fetch(`${baseUrl}/v1/vault/session/vs_test1234567890`, { headers: { 'x-api-key': key } })).json()) as { linked: boolean; user_id: string };
    assert.equal(linked.linked, true);
    assert.equal(linked.user_id, 'usr_test123456');

    const stored = (await (await fetch(`${baseUrl}/v1/vault/card`, { headers: { 'x-api-key': key } })).json()) as { linked: boolean; user_id: string };
    assert.equal(stored.linked, true);
    assert.equal(stored.user_id, 'usr_test123456');
  });

  it('refuses a session id that is not one', async () => {
    const response = await fetch(`${baseUrl}/v1/vault/session/not-a-session`, { headers: { 'x-api-key': key } });
    assert.equal(response.status, 404);
  });
});
