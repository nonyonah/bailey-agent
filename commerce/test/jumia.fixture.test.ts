import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { JumiaAdapter, jumiaItemId } from '../src/merchants/jumia/adapter.ts';
import { chromium, type Browser } from 'playwright';
import { PlaywrightProvider, SessionStore } from '../src/browser/session.ts';
import { MemorySearchCache, isAllowlisted } from '../src/core/merchant.ts';
import { startStore, type FakeStore } from './fixtures/store.ts';

let store: FakeStore;
let directory: string;
let provider: PlaywrightProvider;
let sessionStore: SessionStore;
let key: Buffer;
let browser: Browser;

const context = { userId: 'user-one', city: 'Lagos', device: 'desktop' as const };

function adapter(cache = new MemorySearchCache()) {
  return new JumiaAdapter({ provider, origin: store.origin, cache, cacheTtlSeconds: 900, screenshotsDir: directory });
}

/** The cookie the fixture store treats as a signed-in Jumia account. */
const sessionFor = (value: string) => ({
  cookies: [
    {
      name: 'sess',
      value,
      domain: new URL(store.origin).hostname,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax' as const,
    },
  ],
  origins: [],
});

before(async () => {
  store = await startStore();
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-'));
  key = randomBytes(32);
  browser = await chromium.launch({ headless: true });
  sessionStore = new SessionStore(path.join(directory, 'sessions'), key);
  provider = new PlaywrightProvider({
    launch: async () => browser,
    auditDir: path.join(directory, 'audit'),
    store: sessionStore,
    headless: true,
    allowLocalhttp: true,
  });
});

after(async () => {
  await browser.close();
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('jumia adapter over a local store', async () => {
  it('reads exact prices from the catalog page and caches them', async () => {
    const jumia = adapter();
    const first = await jumia.search({ query: 'notebook', limit: 5 }, context);
    assert.equal(first.cached, false);
    assert.equal(first.items.length, 1);
    const [item] = first.items;
    assert.ok(item);
    assert.equal(item.title, 'Generic Notebook A5');
    assert.deepEqual(item.price, { currency: 'NGN', units: 520_000 });
    assert.equal(item.merchant, 'jumia');
    assert.equal(Buffer.from(item.id.split(':')[1] ?? '', 'base64url').toString('utf8'), `${store.origin}${'/generic-notebook-a5-123456789.html'}`);

    const second = await jumia.search({ query: 'notebook', limit: 5 }, context);
    assert.equal(second.cached, true);
  });

  it('reads a product page with its variants and add-ons', async () => {
    const jumia = adapter();
    const detail = await jumia.item(jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`), context);
    assert.equal(detail.title, 'Generic Notebook A5');
    assert.deepEqual(detail.price, { currency: 'NGN', units: 520_000 });
    assert.equal(detail.variants[0]?.title, 'Blue');
    assert.deepEqual(detail.variants[0]?.price, { currency: 'NGN', units: 520_000 });
    assert.deepEqual(detail.addOns[0]?.price, { currency: 'NGN', units: 50_000 });
  });

  it('quotes the cart totals the page states, never a computed price', async () => {
    const jumia = adapter();
    const terms = await jumia.quote(
      {
        itemId: jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`),
        quantity: 2,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5244, longitude: 3.3792 } },
      },
      context,
    );
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 1_040_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 150_000 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 1_190_000 });
    assert.equal(terms.totalIsFinal, true);
    assert.equal(terms.quantity, 2);
    assert.equal(terms.paymentMethod, 'merchant_checkout');
    assert.ok(terms.expiresAt > terms.createdAt);
    assert.match(terms.delivery.targetHash, /^[A-Za-z0-9_-]{43}$/);
  });

  it('refuses an impossible quantity instead of guessing', async () => {
    const jumia = adapter();
    await assert.rejects(
      jumia.quote(
        {
          itemId: jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`),
          quantity: 11,
          mode: 'handoff',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } },
        },
        context,
      ),
      /quantity must be a whole number from 1 to 10/,
    );
  });

  it('tells a search with no results apart from an unreadable page', async () => {
    const jumia = adapter();
    await assert.rejects(
      jumia.search({ query: 'nothing-matches-this', limit: 5 }, context),
      (error: Error & { code?: string; details?: { product_cards?: number; observed_url?: string } }) => {
        assert.equal(error.code, 'not_found');
        assert.equal(error.details?.product_cards, 0);
        assert.match(error.details?.observed_url ?? '', /\/catalog\/\?q=/);
        return true;
      },
    );
  });

  it('names a bot challenge instead of calling it an empty search', async () => {
    const jumia = adapter();
    await assert.rejects(
      jumia.search({ query: 'challenge', limit: 5 }, context),
      (error: Error & { code?: string; details?: { challenge?: string } }) => {
        assert.equal(error.code, 'merchant_blocked');
        assert.equal(error.details?.challenge, 'just a moment');
        return true;
      },
    );
  });

  it('signs in from the handoff link and reaches checkout on the linked session', async () => {
    const jumia = adapter();
    const user = { ...context, userId: 'linked-user' };
    const handoff = jumia.loginHandoff();
    assert.match(handoff.url, /\/customer\/account\/login\/\?return=/);
    assert.match(handoff.instructions, /password/i);

    const linked = await jumia.linkSession(
      {
        cookies: [
          {
            name: 'sess',
            value: 'yes',
            domain: new URL(store.origin).hostname,
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      },
      user,
    );
    assert.ok(linked.expiresAt > linked.savedAt);

    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    const terms = await jumia.quote(
      { itemId, quantity: 1, mode: 'browser', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      user,
    );
    const ref = await jumia.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
      user,
    );
    assert.match(ref.merchantOrderId, /^browser_/);
    assert.match(ref.url ?? '', /\/checkout\/summary\/$/);
    assert.equal(await jumia.unlinkSession(user), true);
  });

  it('hands the login over instead of filling a guest cart in handoff mode', async () => {
    const jumia = adapter();
    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    const terms = await jumia.quote(
      { itemId, quantity: 1, mode: 'handoff', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      context,
    );
    await assert.rejects(
      jumia.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        context,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean; reconnect_url?: string; needs?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        assert.equal(error.details?.needs, 'signin');
        assert.match(error.details?.reconnect_url ?? '', /\/customer\/account\/login\/\?return=/);
        return true;
      },
    );
  });

  it('fills the cart in the linked session and hands the cart url over', async () => {
    const jumia = adapter();
    const user = { ...context, userId: 'handoff-cart-user' };
    await jumia.linkSession(sessionFor('yes'), user);
    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    const terms = await jumia.quote(
      { itemId, quantity: 1, mode: 'handoff', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      user,
    );
    const ref = await jumia.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
      user,
    );
    assert.match(ref.merchantOrderId, /^cart_/);
    assert.equal(ref.url, `${store.origin}/cart/`);
    assert.equal(await jumia.unlinkSession(user), true);
  });

  it('hands the login over when the linked session is logged out on Jumia', async () => {
    const jumia = adapter();
    const user = { ...context, userId: 'stale-session-user' };
    // A session the store no longer treats as signed in: the account page asks for login.
    await jumia.linkSession(sessionFor('no'), user);
    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    const terms = await jumia.quote(
      { itemId, quantity: 1, mode: 'handoff', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      user,
    );
    await assert.rejects(
      jumia.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        user,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        return true;
      },
    );
    assert.equal(await jumia.unlinkSession(user), true);
  });

  it('hands the login over when only a guest session was saved earlier', async () => {
    const jumia = adapter();
    const user = { ...context, userId: 'guest-session-user' };
    // A session saved by a guest cart run (or before sign-in tracking existed):
    // it resumes, but it is not a login and must not be treated as one.
    await sessionStore.save(user.userId, {
      state: { cookies: [], origins: [] },
      expiresAt: Date.now() + 3_600_000,
      city: user.city,
      device: user.device,
    });
    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    const terms = await jumia.quote(
      { itemId, quantity: 1, mode: 'handoff', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      user,
    );
    await assert.rejects(
      jumia.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        user,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        return true;
      },
    );
    await jumia.unlinkSession(user);
  });

  it('refuses browser checkout without a session', async () => {
    const jumia = adapter();
    const itemId = jumiaItemId(`${store.origin}/generic-notebook-a5-123456789.html`);
    // A browser quote keeps the cart and login for the next run, under its own key.
    const browserTerms = await jumia.quote(
      { itemId, quantity: 1, mode: 'browser', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
      { ...context, userId: 'user-two' },
    );
    assert.equal(browserTerms.mode, 'browser');
    await assert.rejects(
      jumia.startOrder(
        { terms: browserTerms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: browserTerms.total, userRefHash: 'u_hash' },
        { ...context, userId: 'user-two' },
      ),
      (error: Error & { code?: string; details?: { reconnect_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.match(error.details?.reconnect_url ?? '', /\/customer\/account\/login\//);
        return true;
      },
    );
  });

  it('writes an audit line for each step and none of them carry card fields', async () => {
    const auditDir = path.join(directory, 'audit');
    const day = new Date().toISOString().slice(0, 10);
    const lines = (await readFile(path.join(auditDir, `${day}.jsonl`), 'utf8')).trim().split('\n');
    const actions = lines.map((line) => JSON.parse(line) as { action: string });
    assert.ok(actions.some((entry) => entry.action === 'cart_item_added'));
    assert.ok(actions.some((entry) => entry.action === 'quote_read'));
    assert.ok(!lines.join('').match(/cvv|card_number|pan/i));
  });

  it('refuses an item id that points off the merchant host', async () => {
    const jumia = adapter();
    await assert.rejects(jumia.item(jumiaItemId('https://evil.example/item-123456789.html'), context), /merchant host/);
  });
});

describe('saved browser sessions', async () => {
  it('round trips through encryption and refuses a wrong key', async () => {
    const sessions = new SessionStore(path.join(directory, 'sessions'), key);
    await sessions.save('user-one', { state: { cookies: [] }, expiresAt: Date.now() + 60_000, city: 'Lagos', device: 'desktop' });
    const loaded = await sessions.load('user-one');
    assert.deepEqual(loaded?.state, { cookies: [] });
    assert.equal(loaded?.city, 'Lagos');

    const wrong = new SessionStore(path.join(directory, 'sessions'), randomBytes(32));
    await assert.rejects(wrong.load('user-one'), /integrity check/);
  });

  it('forgets an expired session', async () => {
    const sessions = new SessionStore(path.join(directory, 'sessions'), key);
    await sessions.save('user-two', { state: { cookies: [] }, expiresAt: Date.now() + 1_000, city: 'Lagos', device: 'desktop' });
    assert.equal(await sessions.load('user-two', Date.now() + 5_000), null);
    assert.equal(await sessions.load('user-two'), null);
  });

  it('deletes a user session on request', async () => {
    const sessions = new SessionStore(path.join(directory, 'sessions'), key);
    await sessions.save('user-three', { state: {}, expiresAt: Date.now() + 60_000, city: 'Lagos', device: 'desktop' });
    assert.equal(await sessions.delete('user-three'), true);
    assert.equal(await sessions.load('user-three'), null);
  });
});

describe('allowlist', async () => {
  it('accepts only https hosts on the list and their subdomains', async () => {
    assert.equal(isAllowlisted('https://www.jumia.com.ng/cart/', ['jumia.com.ng']), true);
    assert.equal(isAllowlisted('https://jumia.com.ng.evil.example/', ['jumia.com.ng']), false);
    assert.equal(isAllowlisted('http://127.0.0.1:1234/', ['jumia.com.ng']), false);
  });
});
