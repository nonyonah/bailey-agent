import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { MemorySearchCache, type MerchantAdapter } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import {
  CONSOLE_COOKIE,
  CONSOLE_TTL_SECONDS,
  consoleCookie,
  consolePage,
  readConsoleCookie,
} from '../src/api/console.ts';

const approvalSecret = 'c'.repeat(40);
const userSalt = 'c'.repeat(32);
const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

describe('console sessions', async () => {
  it('names one developer until it expires, and refuses anything else', async () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const cookie = consoleCookie(approvalSecret, `dev_${'a'.repeat(24)}`, now);
    assert.equal(readConsoleCookie(approvalSecret, cookie, now + 1000), `dev_${'a'.repeat(24)}`);

    // Stale: past its own expiry.
    assert.equal(readConsoleCookie(approvalSecret, cookie, now + (CONSOLE_TTL_SECONDS + 1) * 1000), null);
    // Forged: a different secret signs a different developer.
    assert.equal(readConsoleCookie('d'.repeat(40), cookie, now), null);
    // Tampered: the developer id swapped under the same signature.
    const [, expires, sig] = cookie.split('.');
    assert.equal(readConsoleCookie(approvalSecret, `dev_${'b'.repeat(24)}.${expires}.${sig}`, now), null);
    // Malformed.
    assert.equal(readConsoleCookie(approvalSecret, 'nonsense', now), null);
    assert.equal(readConsoleCookie(approvalSecret, undefined, now), null);
  });

  it('escapes merchant text on the page, so a product title cannot become script', async () => {
    const page = consolePage({
      developer: { id: `dev_${'a'.repeat(24)}`, name: '<script>alert(1)</script>', webhookUrl: null, webhookSecretId: null, testMode: true },
      spend: [{ window: 'daily', used: parseMoney('100.00', 'NGN') }],
      funnel: [{ stage: 'search', count: 1 }],
      ordersByStatus: [{ status: 'placed', count: 1 }],
      orders: [{
        id: `ord_${'b'.repeat(24)}`,
        status: 'placed',
        merchant: 'jumia',
        title: '"><img src=x onerror=alert(1)>',
        total: parseMoney('5200.00', 'NGN'),
        at: Date.parse('2026-12-04T12:00:00Z'),
      }],
      events: [],
    });
    assert.equal(page.includes('<script>alert(1)</script>'), false);
    assert.equal(page.includes('<img src=x'), false);
    assert.ok(page.includes('&lt;script&gt;'));
    assert.ok(page.includes('&quot;&gt;&lt;img'));
    assert.ok(page.includes('5200.00 NGN'));
  });
});

describe('the console over HTTP', async () => {
  let store: Store;
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let key: string;
  let developerId: string;
  let directory: string;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-console-'));
    store = new Store(path.join(directory, 'commerce.db'));
    const developer = await store.registerDeveloper({ name: 'Console Co', testMode: true });
    key = developer.apiKey;
    developerId = developer.id;
    await store.createOrder(
      {
        developerId,
        merchant: 'jumia',
        quoteId: 'qte_' + 'a'.repeat(24),
        termsHash: 'b'.repeat(43),
        title: 'Generic Notebook A5',
        quantity: 1,
        total: parseMoney('5200.00', 'NGN'),
        maxSpend: parseMoney('5200.00', 'NGN'),
        userRefHash: store.userRefHash('console-user', userSalt),
        idempotencyKey: 'console-1',
      },
      caps,
    );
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

  const form = (body: Record<string, string>) => ({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    redirect: 'manual' as const,
  });

  it('shows a sign-in form and nothing else to anyone without a session', async () => {
    const response = await fetch(`${baseUrl}/console`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('Sign in'));
    assert.equal(html.includes('Console Co'), false);
    assert.equal(html.includes(key), false);
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  });

  it('refuses a key it does not know', async () => {
    const response = await fetch(`${baseUrl}/console/login`, form({ api_key: 'sk_test_nope' }));
    assert.equal(response.status, 401);
    assert.ok((await response.text()).includes('not recognised'));
  });

  it('signs a developer in with a cookie, never with their key in the page', async () => {
    const login = await fetch(`${baseUrl}/console/login`, form({ api_key: key }));
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie') ?? '';
    assert.ok(cookie.startsWith(`${CONSOLE_COOKIE}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);

    const session = cookie.split(';')[0] ?? '';
    const page = await fetch(`${baseUrl}/console`, { headers: { cookie: session } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('Console Co'));
    assert.ok(html.includes('Generic Notebook A5'));
    assert.ok(html.includes('5200.00 NGN'));
    // The console reads through the store: the key is nowhere in the response.
    assert.equal(html.includes(key), false);
  });

  it('refuses a forged cookie the same way it refuses no cookie', async () => {
    const response = await fetch(`${baseUrl}/console`, {
      headers: { cookie: `${CONSOLE_COOKIE}=dev_${'z'.repeat(24)}.9999999999.${'0'.repeat(64)}` },
    });
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes('Sign in'));
  });

  it('saves an https webhook URL and refuses anything else', async () => {
    const session = (await fetch(`${baseUrl}/console/login`, form({ api_key: key }))).headers.get('set-cookie')?.split(';')[0] ?? '';

    const refused = await fetch(`${baseUrl}/console/webhook`, {
      ...form({ webhook_url: 'http://insecure.example/hook' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session },
    });
    assert.equal(refused.status, 303);
    assert.equal(refused.headers.get('location'), '/console?notice=bad-url');
    assert.equal((await store.developerById(developerId)).webhookUrl, null);

    const saved = await fetch(`${baseUrl}/console/webhook`, {
      ...form({ webhook_url: 'https://example.test/hook' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session },
    });
    assert.equal(saved.headers.get('location'), '/console?notice=saved');
    assert.equal((await store.developerById(developerId)).webhookUrl, 'https://example.test/hook');
  });

  it('toggles test mode, and says so', async () => {
    const session = (await fetch(`${baseUrl}/console/login`, form({ api_key: key }))).headers.get('set-cookie')?.split(';')[0] ?? '';
    const off = await fetch(`${baseUrl}/console/test-mode`, {
      ...form({}),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session },
    });
    assert.equal(off.headers.get('location'), '/console?notice=test-off');
    assert.equal((await store.developerById(developerId)).testMode, false);

    const on = await fetch(`${baseUrl}/console/test-mode`, {
      ...form({ test_mode: 'on' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session },
    });
    assert.equal(on.headers.get('location'), '/console?notice=test-on');
    assert.equal((await store.developerById(developerId)).testMode, true);
  });

  it('refuses a console write with no session rather than trusting the form', async () => {
    const response = await fetch(`${baseUrl}/console/webhook`, form({ webhook_url: 'https://example.test/hook' }));
    assert.equal(response.status, 401);
    assert.equal((await store.developerById(developerId)).webhookUrl, 'https://example.test/hook');
  });
});
