import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { startStore, type FakeStore } from './fixtures/store.ts';
import { PlaywrightProvider, SessionStore } from '../src/browser/session.ts';
import { JumiaAdapter } from '../src/merchants/jumia/adapter.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { webAppAt } from '../src/api/web.ts';
import { sign } from '../src/api/webhooks.ts';
import { CommerceClient, ApiError } from '../src/sdk/client.ts';
import { buyTool } from '../src/sdk/index.ts';
import { createToolHandlers } from '../src/mcp/tools.ts';
import type { Caps } from '../src/core/limits.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const caps: Caps = {
  perOrder: naira('50000.00'),
  daily: naira('100000.00'),
  weekly: naira('300000.00'),
  monthly: naira('1000000.00'),
};
const userSalt = 'u'.repeat(40);
const approvalSecret = 'a'.repeat(40);

let store: FakeStore;
let browser: Browser;
let db: Store;
let api: ReturnType<typeof createApiServer>;
let baseUrl: string;
let apiKey: string;
let developerId: string;
let directory: string;

/** The deployment knobs this suite set, so they are put back afterwards. */
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  // This suite's store is Jumia's fixture: name it as the default search store,
  // the way a deployment would, instead of the live Supermart a plain search now
  // prefers. Both knobs are the operator's own, not test-only branches.
  for (const name of ['SEARCH_MERCHANT', 'JUMIA_ENABLED']) savedEnv[name] = process.env[name];
  process.env.SEARCH_MERCHANT = 'jumia';
  process.env.JUMIA_ENABLED = 'true';
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-e2e-'));
  store = await startStore();
  browser = await chromium.launch({ headless: true });
  const provider = new PlaywrightProvider({
    auditDir: path.join(directory, 'audit'),
    store: new SessionStore(path.join(directory, 'sessions'), randomBytes(32)),
    launch: async () => browser,
    allowLocalhttp: true,
  });
  const registry = new AdapterRegistry();
  registry.register(
    new JumiaAdapter({ provider, origin: store.origin, cacheTtlSeconds: 900, quoteTtlSeconds: 90, screenshotsDir: directory }),
  );

  db = new Store(path.join(directory, 'commerce', 'e2e.db'));
  const developer = await db.registerDeveloper({ name: 'E2E', testMode: true });
  developerId = developer.id;
  apiKey = developer.apiKey;

  const webDir = path.join(directory, 'web');
  await mkdir(webDir, { recursive: true });
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  api = createApiServer({
    store: db,
    registry,
    userSalt,
    approvalSecret,
    reviewBaseUrl: 'https://review.bailey.test',
    caps: () => caps,
    web: webAppAt(webDir),
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await db.close();
  await browser.close();
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('the quickstart, end to end', async () => {
  it('searches, quotes, starts an order and hands the person an approval link', async () => {
    const links: Array<{ orderId: string; url: string }> = [];
    const tool = buyTool({ baseUrl, apiKey, sendLink: (link) => void links.push({ orderId: link.orderId, url: link.url }) });

    const found = await tool.search('notebook', { limit: 5, userRef: 'photon:+2348000000000' });
    assert.equal(found.items.length, 1);
    const item = found.items[0];
    assert.ok(item);
    assert.deepEqual(item.price, { amount: '5200.00', currency: 'NGN' });
    assert.match(item.id, /^jumia:/);

    const order = await tool.buy({
      itemId: item.id,
      delivery: { type: 'coordinates', latitude: 6.5244, longitude: 3.3792 },
      userRef: 'photon:+2348000000000',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      idempotencyKey: 'quickstart-1',
    });
    assert.equal(order.status, 'awaiting_user');
    assert.equal(order.approval_required, true);
    assert.equal(order.total.amount, '6700.00');
    assert.equal(links.length, 1);
    assert.ok(order.approval_url);
    assert.equal(links[0]?.url, order.approval_url);
    assert.match(order.approval_url, /\/approve\?order=ord_[0-9a-f]{24}&terms=[^&]+&sig=[0-9a-f]{40}$/);
  });

  it('hands a card order the vault to approve, with no second approval page', async () => {
    const client = new CommerceClient({ baseUrl, apiKey, client: 'sdk' });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 }, { mode: 'browser' });
    assert.equal(quote.payment_method, 'vaulted_card');
    const order = await client.createOrder({
      quoteId: quote.quote_id,
      mode: 'browser',
      idempotencyKey: 'card-order-1',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-card',
    });

    // The card is approved where the card is, so there is no approval page here.
    assert.equal(order.approval_url, undefined);
    assert.match(String((order as unknown as { next_step?: string }).next_step), /pay-vault/);
  });

  it('opens an order approval link as the order page, not the passkey shell', async () => {
    const client = new CommerceClient({ baseUrl, apiKey, client: 'sdk' });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    const order = await client.createOrder({
      quoteId: quote.quote_id,
      mode: 'handoff',
      idempotencyKey: 'approval-page-1',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-1',
    });

    const link = new URL(String(order.approval_url));
    const page = await fetch(`${baseUrl}${link.pathname}${link.search}`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /<div id="root">/);
    assert.doesNotMatch(html, /a transfer needs a chain/);
    // The page reads the order it is approving from the signed link, with no
    // sandbox wording and no test-mode restriction.
    const data = await fetch(`${baseUrl}/approve/order/data${link.search}`);
    assert.equal(data.status, 200);
    const body = (await data.json()) as { order_id: string; title: string; merchant: string; total: { amount: string; currency: string }; approved: boolean; enrolled: boolean };
    assert.equal(body.order_id, order.order_id);
    assert.equal(body.merchant, 'jumia');
    assert.equal(body.approved, false);
    assert.equal(body.enrolled, false);
    assert.doesNotMatch(JSON.stringify(body), /sandbox/i);
    // A link whose signature does not match is refused.
    const forged = await fetch(`${baseUrl}/approve/order/data?order=${order.order_id}&terms=${link.searchParams.get('terms')}&sig=${'0'.repeat(40)}`);
    assert.equal(forged.status, 403);
  });

  it('records an approval only when the review site signs the exact terms', async () => {
    const client = new CommerceClient({ baseUrl, apiKey, client: 'sdk' });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    const order = await client.createOrder({
      quoteId: quote.quote_id,
      mode: 'handoff',
      idempotencyKey: 'approval-1',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-1',
    });
    const termsHash = new URL(order.approval_url ?? '').searchParams.get('terms') ?? '';
    assert.ok(termsHash.length > 0);

    const body = {
      order_id: order.order_id,
      terms_hash: decodeURIComponent(termsHash),
      challenge_id: 'apt_' + 'b'.repeat(24),
      verified_at: Date.now(),
    };
    const forged = await fetch(`${baseUrl}/v1/orders/${order.order_id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-approval-signature': sign('wrong'.repeat(8), JSON.stringify(body)) },
      body: JSON.stringify(body),
    });
    assert.equal(forged.status, 401);

    const signed = await fetch(`${baseUrl}/v1/orders/${order.order_id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-approval-signature': sign(approvalSecret, JSON.stringify(body)) },
      body: JSON.stringify(body),
    });
    assert.equal(signed.status, 200);
    const approved = (await signed.json()) as { status: string; approved: boolean };
    assert.equal(approved.approved, true);
    // Approval is consent, not payment: the merchant still owns the paid state.
    assert.equal(approved.status, 'awaiting_user');

    const replay = await fetch(`${baseUrl}/v1/orders/${order.order_id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-approval-signature': sign(approvalSecret, JSON.stringify(body)) },
      body: JSON.stringify(body),
    });
    assert.equal(replay.status, 409);
  });

  it('reuses the order for a repeated idempotency key and refuses another developer’s order', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    const input = {
      quoteId: quote.quote_id,
      mode: 'handoff' as const,
      idempotencyKey: 'repeat-1',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-2',
    };
    const first = await client.createOrder(input);
    const second = await client.createOrder(input);
    assert.equal(second.order_id, first.order_id);

    const other = await db.registerDeveloper({ name: 'Other' });
    const stranger = new CommerceClient({ baseUrl, apiKey: other.apiKey });
    await assert.rejects(
      () => stranger.order(first.order_id),
      (error: Error & { code?: string }) => error instanceof ApiError && error.code === 'not_found',
    );
  });

  it('refuses a quote without delivery, an address_id, and a mode the store does not offer', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const call = (body: unknown) =>
      fetch(`${baseUrl}/v1/quote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(body),
      });
    assert.equal((await call({ item_id: item.id })).status, 400);
    assert.equal((await call({ item_id: item.id, delivery: { type: 'address', address_id: 'addr_1' } })).status, 400);
    const browserQuote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 }, { mode: 'browser' });
    assert.equal(browserQuote.mode, 'browser');
  });

  it('tells the person how the store can be paid, naming who pays rather than the code path', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    assert.deepEqual(quote.payment_modes?.map((mode) => mode.name), ['Pay from your wallet in the app', 'Pay by card at checkout']);
    assert.deepEqual(quote.payment_modes?.map((mode) => mode.who_pays), ['you', 'Bailey']);
    assert.match(quote.say_this ?? '', /Jumia takes payment two ways/);
    assert.match(quote.say_this ?? '', /Which one\?$/);
    // The mode in force, not the mode code: this quote is a handoff.
    assert.match(quote.paying ?? '', /^You are paying Jumia from your own account in its app/);
  });

  it('reports the funnel, consumers and per-merchant success', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const summary = (await client.summary()) as {
      funnel: Array<{ stage: string; count: number }>;
      consumers: { week: { bailey: number } };
      merchant_success: Array<{ merchant: string; rate: number }>;
      orders_by_status: Array<{ status: string; count: number }>;
    };
    assert.ok((summary.funnel.find((stage) => stage.stage === 'search')?.count ?? 0) >= 1);
    assert.ok(summary.orders_by_status.some((row) => row.status === 'awaiting_user'));
    assert.equal(summary.merchant_success[0]?.merchant, 'jumia');
    const events = await client.events();
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('2348000000000'));
    assert.ok(!/cvv|pan|password/i.test(serialized));
  });

  it('advances an approved order only from what the merchant page shows', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    const order = await client.createOrder({
      quoteId: quote.quote_id,
      mode: 'handoff',
      idempotencyKey: 'observe-1',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-observe',
    });

    const observe = (signature: string, observedAt: number) =>
      fetch(`${baseUrl}/v1/orders/${order.order_id}/observe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-worker-signature': signature },
        body: JSON.stringify({ observed_at: observedAt }),
      });

    // Nothing to observe before the person approves.
    let at = Date.now();
    assert.equal((await observe(sign(approvalSecret, JSON.stringify({ order_id: order.order_id, scope: 'observe', observed_at: at }), at), at)).status, 409);

    const termsHash = new URL(order.approval_url ?? '').searchParams.get('terms') ?? '';
    const approvalBody = { order_id: order.order_id, terms_hash: termsHash, challenge_id: 'apt_' + 'c'.repeat(24), verified_at: Date.now() };
    await fetch(`${baseUrl}/v1/orders/${order.order_id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-approval-signature': sign(approvalSecret, JSON.stringify(approvalBody)) },
      body: JSON.stringify(approvalBody),
    });

    // Approved, but the merchant still shows no order.
    at = Date.now();
    assert.equal((await observe(sign(approvalSecret, JSON.stringify({ order_id: order.order_id, scope: 'observe', observed_at: at }), at), at)).status, 404);

    await new Promise((resolve) => setTimeout(resolve, 5));
    at = Date.now();
    const forged = await observe(sign('n'.repeat(40), JSON.stringify({ order_id: order.order_id, scope: 'observe', observed_at: at }), at), at);
    assert.equal(forged.status, 401);

    store.placeOrder({ title: 'Generic Notebook A5', total: '6,700.00', status: 'Processing', reference: 'JM-9001' });
    at = Date.now();
    const advanced = await observe(sign(approvalSecret, JSON.stringify({ order_id: order.order_id, scope: 'observe', observed_at: at }), at), at);
    assert.equal(advanced.status, 200);
    const body = (await advanced.json()) as { status: string; receipt: string | null; evidence: string | null };
    assert.equal(body.status, 'placed');
    assert.equal(body.receipt, 'JM-9001');
    assert.match(body.evidence ?? '', /Processing/);

    const events = await client.events();
    const types = events.events.map((event) => event['type']);
    assert.ok(types.includes('paid'));
    assert.ok(types.includes('placed'));
  });

  it('refuses to advance when the merchant total disagrees with the approval', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const found = await client.search('notebook');
    const item = found.items[0];
    assert.ok(item);
    const quote = await client.quote(item.id, { type: 'coordinates', latitude: 6.5, longitude: 3.3 });
    const order = await client.createOrder({
      quoteId: quote.quote_id,
      mode: 'handoff',
      idempotencyKey: 'observe-mismatch',
      maxSpend: { amount: '7000.00', currency: 'NGN' },
      userRef: 'buyer-mismatch',
    });
    const termsHash = new URL(order.approval_url ?? '').searchParams.get('terms') ?? '';
    const approvalBody = { order_id: order.order_id, terms_hash: termsHash, challenge_id: 'apt_' + 'd'.repeat(24), verified_at: Date.now() };
    await fetch(`${baseUrl}/v1/orders/${order.order_id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-approval-signature': sign(approvalSecret, JSON.stringify(approvalBody)) },
      body: JSON.stringify(approvalBody),
    });
    store.placeOrder({ title: 'Generic Notebook A5', total: '7,200.00', status: 'Processing', reference: 'JM-9002' });
    const at = Date.now();
    const response = await fetch(`${baseUrl}/v1/orders/${order.order_id}/observe`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'x-worker-signature': sign(approvalSecret, JSON.stringify({ order_id: order.order_id, scope: 'observe', observed_at: at }), at),
      },
      body: JSON.stringify({ observed_at: at }),
    });
    assert.equal(response.status, 409);
    assert.equal((await client.order(order.order_id)).status, 'awaiting_user');
  });

  it('exposes the same four steps to MCP callers', async () => {
    const client = new CommerceClient({ baseUrl, apiKey, client: 'mcp' });
    const tools = createToolHandlers({ client });
    const search = await tools.search({ query: 'notebook', limit: 3 });
    assert.equal(search.isError, undefined);
    const parsed = JSON.parse(search.content[0]?.text ?? '{}') as { items: Array<{ id: string }> };
    const item = parsed.items[0];
    assert.ok(item);
    const quote = await tools.quote({ item_id: item.id, delivery: { latitude: 6.5, longitude: 3.3 } });
    assert.equal((JSON.parse(quote.content[0]?.text ?? '{}') as { total: { amount: string } }).total.amount, '6700.00');
    const buy = await tools.buy({
      item_id: item.id,
      delivery: { latitude: 6.5, longitude: 3.3 },
      user_ref: 'mcp-user-1',
      max_spend: { amount: '7000.00', currency: 'NGN' },
      idempotency_key: 'mcp-1',
    });
    const order = JSON.parse(buy.content[0]?.text ?? '{}') as { order_id: string; approval_url: string; next_step: string };
    assert.match(order.approval_url, /\/approve\?order=ord_[0-9a-f]{24}&terms=/);
    assert.match(order.next_step, /Do not approve/);
    const status = await tools.status({ order_id: order.order_id });
    assert.equal((JSON.parse(status.content[0]?.text ?? '{}') as { status: string }).status, 'awaiting_user');
  });
});

describe('login handoff', async () => {
  it('names the merchant login page and keeps a linked session encrypted', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    const handoff = await client.login('jumia');
    assert.equal(handoff.merchant, 'jumia');
    assert.match(handoff.login_url, /\/customer\/account\/login\/\?return=/);
    assert.match(handoff.instructions, /password/i);

    const state = {
      cookies: [
        {
          name: 'sess',
          value: 'secret-cookie-value',
          domain: '127.0.0.1',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    };
    const linked = await client.linkSession('jumia', state, { userRef: 'linked-api-user' });
    assert.equal(linked.linked, true);
    assert.ok(new Date(linked.expires_at ?? 0).getTime() > Date.now());

    const files = await readdir(path.join(directory, 'sessions'));
    assert.ok(files.length >= 1);
    for (const file of files) {
      const sealed = await readFile(path.join(directory, 'sessions', file), 'utf8');
      assert.ok(!sealed.includes('secret-cookie-value'));
    }

    const removed = await client.unlinkSession('jumia', { userRef: 'linked-api-user' });
    assert.equal(removed.removed, true);
  });

  it('refuses a session that is not a Playwright storage state', async () => {
    const client = new CommerceClient({ baseUrl, apiKey });
    await assert.rejects(
      () => client.linkSession('jumia', { cookies: 'not-an-array' }, { userRef: 'bad-state' }),
      (error: Error) => error instanceof ApiError && error.code === 'invalid_input',
    );
    await assert.rejects(
      () => client.linkSession('jumia', null, { userRef: 'bad-state' }),
      (error: Error) => error instanceof ApiError && error.code === 'invalid_input',
    );
    assert.equal((await client.unlinkSession('jumia', { userRef: 'bad-state' })).removed, false);
  });
});
