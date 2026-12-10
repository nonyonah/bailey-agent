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
import { SigninRelay, signinPage } from '../src/api/signin.ts';

const approvalSecret = 's'.repeat(40);
const userSalt = 's'.repeat(32);
const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

describe('the sign-in relay', async () => {
  it('hands a password over exactly once, to the token that was issued', async () => {
    const at = Date.parse('2026-12-05T12:00:00Z');
    const relay = new SigninRelay();
    const entry = relay.create({ origin: 'https://example.com', label: 'example.com', token: 'a'.repeat(32), at });

    assert.equal(relay.claim(entry.token, at), null, 'nothing to claim before the person types');
    assert.ok(relay.submit(entry.token, 'hunter2', at));
    assert.equal(relay.submit(entry.token, 'second', at), null, 'one password per link');
    const claimed = relay.claim(entry.token, at);
    assert.equal(claimed?.secret, 'hunter2');
    assert.equal(relay.claim(entry.token, at), null, 'a claimed link is spent');
  });

  it('expires, and forgets what it held', async () => {
    const at = Date.parse('2026-12-05T12:00:00Z');
    const relay = new SigninRelay(1000);
    relay.create({ origin: 'https://example.com', label: '', token: 'b'.repeat(32), at });
    assert.equal(relay.open('b'.repeat(32), at + 999)?.token, 'b'.repeat(32));
    assert.equal(relay.open('b'.repeat(32), at + 1001), null);
  });

  it('asks for a code when the site wants a code', async () => {
    const page = signinPage({ token: 'd'.repeat(32), origin: 'https://example.com', label: 'Example', kind: 'code' });
    assert.ok(page.includes('Enter the code'));
    assert.ok(page.includes('autocomplete="one-time-code"'));
    assert.equal(page.includes('type="password"'), false);
  });

  it('escapes the merchant label so it cannot become markup', async () => {
    const page = signinPage({ token: 'c'.repeat(32), origin: 'https://example.com', label: '<img src=x onerror=alert(1)>' });
    assert.equal(page.includes('<img src=x'), false);
    assert.ok(page.includes('&lt;img'));
    assert.match(page, /type="password"/);
    assert.equal(page.includes('name="password" value'), false);
  });
});

describe('the sign-in relay over HTTP', async () => {
  let store: Store;
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let key: string;
  let directory: string;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-signin-'));
    store = new Store(path.join(directory, 'commerce.db'));
    key = (await store.registerDeveloper({ name: 'Signin Co', testMode: true })).apiKey;
    const registry = new AdapterRegistry();
    registry.register({
      id: 'jumia',
      modes: ['handoff'],
      rails: ['bank_transfer'],
      allowlist: ['jumia.com.ng'],
      async search() {
        return { items: [], cached: false };
      },
      async item() {
        throw new Error('not used');
      },
      async quote() {
        throw new Error('not used');
      },
      async startOrder() {
        throw new Error('not used');
      },
      async getStatus() {
        return null;
      },
    } satisfies MerchantAdapter & { cache?: MemorySearchCache });
    api = createApiServer({
      store,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const page = (body: Record<string, string>) => ({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    redirect: 'manual' as const,
  });

  it('issues a one-time link only to a keyed caller, and never returns the password', async () => {
    const unauthorised = await fetch(`${baseUrl}/v1/signin`, { method: 'POST', body: '{}' });
    assert.equal(unauthorised.status, 401);

    const created = await fetch(`${baseUrl}/v1/signin`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: 'https://quotes.toscrape.com/login', label: 'Quotes' }),
    });
    assert.equal(created.status, 200);
    const { token, url } = (await created.json()) as { token: string; url: string };
    assert.match(token, /^[a-f0-9]{32}$/);
    assert.ok(url.endsWith(`/signin/${token}`));

    const form = await fetch(`${baseUrl}/signin/${token}`);
    assert.equal(form.status, 200);
    assert.ok((await form.text()).includes('Enter your password'));

    const codeLink = await fetch(`${baseUrl}/v1/signin`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: 'https://quotes.toscrape.com/login', label: 'Quotes', kind: 'code' }),
    });
    const codeBody = (await codeLink.json()) as { token: string; kind: string };
    assert.equal(codeBody.kind, 'code');
    const codePage = await fetch(`${baseUrl}/signin/${codeBody.token}`);
    assert.ok((await codePage.text()).includes('Enter the code'));
    await fetch(`${baseUrl}/signin/${codeBody.token}`, page({ password: '123456' }));
    const codeClaim = await fetch(`${baseUrl}/v1/signin/${codeBody.token}/claim`, { method: 'POST', headers: { 'x-api-key': key }, body: '{}' });
    assert.equal(((await codeClaim.json()) as { password: string }).password, '123456');

    const empty = await fetch(`${baseUrl}/v1/signin/${token}/claim`, { method: 'POST', headers: { 'x-api-key': key }, body: '{}' });
    assert.equal(empty.status, 404, 'nothing to claim until the person submits');

    const submitted = await fetch(`${baseUrl}/signin/${token}`, page({ password: 'correct horse battery' }));
    assert.equal(submitted.status, 200);
    assert.ok((await submitted.text()).includes('Password sent'));

    const claimed = await fetch(`${baseUrl}/v1/signin/${token}/claim`, { method: 'POST', headers: { 'x-api-key': key }, body: '{}' });
    assert.equal(claimed.status, 200);
    const body = (await claimed.json()) as { password: string; origin: string };
    assert.equal(body.password, 'correct horse battery');
    assert.equal(body.origin, 'https://quotes.toscrape.com/login');

    const again = await fetch(`${baseUrl}/v1/signin/${token}/claim`, { method: 'POST', headers: { 'x-api-key': key }, body: '{}' });
    assert.equal(again.status, 404, 'a claimed link cannot be read twice');
    const reused = await fetch(`${baseUrl}/signin/${token}`);
    assert.equal(reused.status, 410);
  });
});
