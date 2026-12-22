import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry, MemorySearchCache, type MerchantAdapter } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { AgentcardVaultSessions } from '../src/payments/vaultsession.ts';

const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

const WEBHOOK_SECRET = 'whsec_test_0123456789';

/** A signature the way Agentcard sends one: an HMAC over the timestamp and the raw body. */
function signAgentcard(body: string, secret = WEBHOOK_SECRET, at = Math.floor(Date.now() / 1000)) {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
}

/** Stands in for Agentcard: a token call, a session per request, and users by session id. */
function fakeAgentcard(state: { users: Record<string, string | null>; created: string[]; bodies?: Array<Record<string, unknown>> }) {
  let counter = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'tok_test', expires_in: 3600 }), { status: 200 });
    }
    if (url.endsWith('/vault_sessions') && init?.method === 'POST') {
      counter += 1;
      const id = `vs_test${String(counter).padStart(10, '0')}`;
      state.created.push(id);
      state.bodies?.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({
        id, url: `https://vault.agentcard.sh/v?vs=${id}`,
        poll_interval: 3, expires_at: '2026-12-15T00:00:00Z', test_mode: true,
      }), { status: 201 });
    }
    const match = /\/vault_sessions\/(vs_[A-Za-z0-9]+)$/.exec(url);
    if (match) {
      const id = match[1] as string;
      return new Response(JSON.stringify({
        id, user_id: state.users[id] ?? null, test_mode: true,
        expires_at: '2026-12-15T00:00:00Z',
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
  const state: { users: Record<string, string | null>; created: string[]; bodies?: Array<Record<string, unknown>> } = { users: {}, created: [] };

  const post = (body: unknown) =>
    fetch(`${baseUrl}/v1/vault/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
    });

  const card = async (userRef: string) =>
    (await (await fetch(`${baseUrl}/v1/vault/card?user_ref=${encodeURIComponent(userRef)}`, {
      headers: { 'x-api-key': key },
    })).json()) as { linked: boolean; user_id: string | null; test_mode?: boolean };

  const linkedAt = async (userRef: string) => (await card(userRef)).linked;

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
      vaultWebhook: { secret: WEBHOOK_SECRET, clientId: 'client_staging' },
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('hands back a link and nothing about the card', async () => {
    const response = await post({ user_ref: 'person-a' });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { url: string; id: string; test_mode: boolean };
    assert.match(body.url, /^https:\/\/vault\.agentcard\.sh\//);
    assert.match(body.id, /^vs_test[0-9]{10}$/);
    assert.equal(body.test_mode, true);
    assert.equal(JSON.stringify(body).includes('card_number'), false);
  });

  it('files the vault user under the same id opencommerce knows the shopper by', async () => {
    state.bodies = [];
    const response = await post({ user_ref: 'person-d' });
    assert.equal(response.status, 200);
    // The card stored through this link is the one opencommerce charges when it
    // asks the vault for the shopper with this id; without it no approval link exists.
    assert.deepEqual(state.bodies, [{ external_user_id: store.userRefHash('person-d', 'v'.repeat(32)) }]);
  });

  it('refuses a vault session that names no person', async () => {
    const response = await post({});
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, 'invalid_input');
  });

  it('reports unlinked until the person stores a card, then remembers them', async () => {
    const created = (await (await post({ user_ref: 'person-a' })).json()) as { id: string };
    const pending = (await (await fetch(`${baseUrl}/v1/vault/session/${created.id}`, {
      headers: { 'x-api-key': key },
    })).json()) as { linked: boolean };
    assert.equal(pending.linked, false);

    state.users[created.id] = 'usr_poll123456';
    const linked = (await (await fetch(`${baseUrl}/v1/vault/session/${created.id}`, {
      headers: { 'x-api-key': key },
    })).json()) as { linked: boolean; user_id: string };
    assert.equal(linked.linked, true);
    assert.equal(linked.user_id, 'usr_poll123456');

    const stored = await card('person-a');
    assert.equal(stored.linked, true);
    assert.equal(stored.user_id, 'usr_poll123456');
    assert.equal(stored.test_mode, true);
  });

  it("keeps one person's card apart from another's", async () => {
    assert.equal(await linkedAt('person-b'), false);
  });

  it('refuses a session id that is not one', async () => {
    const response = await fetch(`${baseUrl}/v1/vault/session/not-a-session`, { headers: { 'x-api-key': key } });
    assert.equal(response.status, 404);
  });

  it('refuses to read a card without saying whose', async () => {
    const response = await fetch(`${baseUrl}/v1/vault/card`, { headers: { 'x-api-key': key } });
    assert.equal(response.status, 400);
  });

  it('links a card notified by a signed webhook, with no polling', async () => {
    const created = (await (await post({ user_ref: 'person-c' })).json()) as { id: string };
    const raw = JSON.stringify({
      id: 'evt_hook_1', type: 'vault.session_linked', created: 1_766_000_000, livemode: false,
      data: { vault_session_id: created.id, user_id: 'usr_hook123456', origin: { client_id: 'client_staging' } },
    });
    const response = await fetch(`${baseUrl}/agentcard/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'agentcard-signature': signAgentcard(raw) },
      body: raw,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, linked: true, type: 'vault.session_linked' });

    const stored = await card('person-c');
    assert.equal(stored.linked, true);
    assert.equal(stored.user_id, 'usr_hook123456');

    const session = (await (await fetch(`${baseUrl}/v1/vault/session/${created.id}`, {
      headers: { 'x-api-key': key },
    })).json()) as { linked: boolean; user_id: string };
    assert.equal(session.linked, true);
    assert.equal(session.user_id, 'usr_hook123456');
  });

  it('answers a repeated delivery without acting twice', async () => {
    const raw = JSON.stringify({
      id: 'evt_hook_1', type: 'vault.session_linked', created: 1_766_000_000, livemode: false,
      data: { vault_session_id: 'vs_test9999999999', user_id: 'usr_replayed12', origin: { client_id: 'client_staging' } },
    });
    const response = await fetch(`${baseUrl}/agentcard/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'agentcard-signature': signAgentcard(raw) },
      body: raw,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, duplicate: true });
    assert.equal(await linkedAt('person-c'), true);
  });

  it('rejects a body the signature does not cover', async () => {
    const raw = JSON.stringify({ id: 'evt_forged', type: 'vault.session_linked', created: 1, livemode: false, data: {} });
    for (const signature of [signAgentcard(raw, 'whsec_wrong_0123456789'), '', 't=1,v1=deadbeef']) {
      const response = await fetch(`${baseUrl}/agentcard/webhooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'agentcard-signature': signature },
        body: raw,
      });
      assert.equal(response.status, 401);
    }
  });

  it("acknowledges another client's event without reading it", async () => {
    const raw = JSON.stringify({
      id: 'evt_other_client', type: 'vault.session_linked', created: 1_766_000_000, livemode: false,
      data: { vault_session_id: 'vs_test9999999999', user_id: 'usr_somebody12', origin: { client_id: 'client_production' } },
    });
    const response = await fetch(`${baseUrl}/agentcard/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'agentcard-signature': signAgentcard(raw) },
      body: raw,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, ignored: 'not this client' });
    assert.equal((await card('person-c')).user_id, 'usr_hook123456');
  });
});
