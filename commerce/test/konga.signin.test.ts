/**
 * The Konga sign-in link: the person types their Konga email or phone and
 * password on our page, the browser signs in with them, and the session is kept.
 * Nothing about the password is stored, returned or logged.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { KongaAdapter } from '../src/merchants/konga/adapter.ts';
import { AdapterRegistry, type MerchantAdapter, type MerchantContext } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { CommerceError } from '../src/core/errors.ts';
import { webAppAt } from '../src/api/web.ts';
import type { BrowserProvider, Run, RunContext } from '../src/browser/session.ts';
import type { Caps } from '../src/core/limits.ts';

const context: MerchantContext = { userId: 'user-hash-1', city: 'Lagos', device: 'desktop' };

type Outcome = 'signed-in' | 'wrong-password' | 'needs-code' | 'code-accepted';

/** A login page whose only state is what the adapter reads back from it. */
function fakePage(options: { outcome: Outcome; startUrl?: string }) {
  const page = {
    current: options.startUrl ?? 'https://www.konga.com/account/login',
    passwordVisible: options.outcome !== 'code-accepted',
    codeVisible: options.outcome === 'needs-code' || options.outcome === 'code-accepted',
    filled: {} as Record<string, string>,
    url() {
      return this.current;
    },
    async waitForLoadState() {},
    async waitForTimeout() {},
    async waitForFunction() {
      return true;
    },
    locator(selector: string) {
      const self = this;
      const isCode = selector.includes('one-time-code');
      const isPassword = selector === 'input[type="password"]';
      const loc = {
        first() {
          return loc;
        },
        async waitFor() {
          if (isCode && !self.codeVisible) throw new Error('timeout');
        },
        async count() {
          if (isPassword) return self.passwordVisible ? 1 : 0;
          if (isCode) return self.codeVisible ? 1 : 0;
          return 1;
        },
        async isVisible() {
          return isCode ? self.codeVisible : true;
        },
        async fill(value: string) {
          self.filled[selector] = value;
        },
        async click() {},
      };
      return loc;
    },
    getByRole(_role: string, opts?: { name?: RegExp }) {
      const self = this;
      const loc = {
        first() {
          return loc;
        },
        async count() {
          return 1;
        },
        async click() {
          if (opts?.name?.source === '^login$') {
            if (options.outcome === 'signed-in') {
              self.current = 'https://www.konga.com/account';
              self.passwordVisible = false;
            } else if (options.outcome === 'needs-code') {
              self.current = 'https://www.konga.com/account/login/otp';
              self.passwordVisible = false;
              self.codeVisible = true;
            }
          } else {
            self.current = 'https://www.konga.com/account';
            self.codeVisible = false;
          }
        },
      };
      return loc;
    },
  };
  return page;
}

function providerFor(page: ReturnType<typeof fakePage>) {
  const state = {
    saved: [] as number[],
    savedSignedIn: [] as boolean[],
    audits: [] as Array<{ action: string; detail: Record<string, unknown> }>,
    opened: [] as string[],
  };
  const provider = {
    run: async <T,>(_context: RunContext, work: (run: Run) => Promise<T>): Promise<T> => {
      const run = {
        page,
        open: async (url: string) => {
          state.opened.push(url);
          page.current = url;
        },
        saveSession: async (ttl: number, options?: { signedIn?: boolean }) => {
          state.saved.push(ttl);
          state.savedSignedIn.push(options?.signedIn === true);
          return true;
        },
        audit: async (action: string, detail: Record<string, unknown> = {}) => {
          state.audits.push({ action, detail });
        },
      };
      return work(run as unknown as Run);
    },
  } as unknown as BrowserProvider;
  return { provider, state };
}

describe('konga signIn', async () => {
  it('signs in with the email and password typed on our page and keeps the session', async () => {
    const page = fakePage({ outcome: 'signed-in' });
    const { provider, state } = providerFor(page);
    const adapter = new KongaAdapter({ provider });

    const result = await adapter.signIn({ username: 'ada@example.com', password: 'secret' }, context);

    assert.deepEqual(result, { signedIn: true, needsCode: false, resumeUrl: null });
    assert.equal(page.filled['#username'], 'ada@example.com');
    assert.equal(page.filled['#password'], 'secret');
    assert.equal(state.saved.length, 1);
    assert.deepEqual(state.savedSignedIn, [true], 'a session saved after signing in is marked signed in');
    assert.ok(state.audits.some((entry) => entry.action === 'konga_signin' && entry.detail.signed_in === true));
    // The password is never written to the audit line.
    assert.ok(!JSON.stringify(state.audits).includes('secret'));
  });

  it('reports a wrong password as not signed in, without saving anything', async () => {
    const page = fakePage({ outcome: 'wrong-password' });
    const { provider, state } = providerFor(page);
    const adapter = new KongaAdapter({ provider });

    const result = await adapter.signIn({ username: 'ada@example.com', password: 'wrong' }, context);

    assert.deepEqual(result, { signedIn: false, needsCode: false, resumeUrl: null });
    assert.equal(state.saved.length, 0);
  });

  it('asks for the one-time code Konga sent and resumes on the same page', async () => {
    const page = fakePage({ outcome: 'needs-code' });
    const { provider, state } = providerFor(page);
    const adapter = new KongaAdapter({ provider });

    const first = await adapter.signIn({ username: 'ada@example.com', password: 'secret' }, context);
    assert.equal(first.signedIn, false);
    assert.equal(first.needsCode, true);
    assert.equal(first.resumeUrl, 'https://www.konga.com/account/login/otp');
    assert.equal(state.saved.length, 0);

    const resumePage = fakePage({ outcome: 'code-accepted', startUrl: first.resumeUrl ?? undefined });
    const resumed = providerFor(resumePage);
    const second = await new KongaAdapter({ provider: resumed.provider }).signIn(
      { username: '', code: '123456', resumeUrl: first.resumeUrl },
      context,
    );
    assert.deepEqual(second, { signedIn: true, needsCode: false, resumeUrl: null });
    assert.equal(resumePage.filled['input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[inputmode="numeric"][maxlength]'], '123456');
    assert.equal(resumed.state.saved.length, 1);
  });

  it('hands the login over instead of filling a guest cart in handoff mode', async () => {
    const page = fakePage({ outcome: 'signed-in' });
    const { provider } = providerFor(page);
    const adapter = new KongaAdapter({ provider });
    const total = parseMoney('115000.00', 'NGN');
    const terms = {
      merchant: 'konga',
      itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
      title: 'QASA High Power Blender & Grinder - 2L',
      quantity: 1,
      unitPrice: total,
      subtotal: total,
      fees: { delivery: { currency: 'NGN' as const, units: 0 }, service: { currency: 'NGN' as const, units: 0 }, other: [] },
      total,
      totalIsFinal: false,
      paymentMethod: 'merchant_checkout',
      mode: 'handoff' as const,
      delivery: { summary: 'Enugu, Enugu', targetHash: 'h'.repeat(43) },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    await assert.rejects(
      adapter.startOrder({ terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: total, userRefHash: 'u_hash' }, context),
      (error: Error & { code?: string; details?: { login_required?: boolean; reconnect_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        assert.match(error.details?.reconnect_url ?? '', /\/account\/login$/);
        return true;
      },
    );
  });
});

const naira = (value: string) => parseMoney(value, 'NGN');
const caps: Caps = {
  perOrder: naira('50000.00'),
  daily: naira('100000.00'),
  weekly: naira('300000.00'),
  monthly: naira('1000000.00'),
};

describe('the Konga sign-in link over the API', async () => {
  let directory: string;
  let db: Store;
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let apiKey: string;
  const calls: Array<{ input: Record<string, unknown>; context: MerchantContext }> = [];
  let lastQuoteHash: string | null = null;
  let leakedHash: string | null = null;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-konga-signin-'));
    const registry = new AdapterRegistry();
    const konga = {
      id: 'konga',
      modes: ['browser'],
      rails: ['card'],
      allowlist: ['konga.com'],
      async quote(_request: unknown, ctx: MerchantContext) {
        lastQuoteHash = ctx.userId;
        throw new CommerceError('approval_required', 'Konga keeps a cart only for a signed-in account', {
          login_required: true,
          needs: 'signin',
          merchant: 'konga',
          user_ref_hash: leakedHash ?? ctx.userId,
          city: ctx.city,
          device: ctx.device,
          login_url: 'https://www.konga.com/account/login',
          reconnect_url: 'https://www.konga.com/account/login',
          signin: { tool: 'bailey_browse', open: 'https://www.konga.com/account/login', then: 'signin', finish: 'signin_finish' },
        });
      },
      async signIn(input: Record<string, unknown>, ctx: MerchantContext) {
        calls.push({ input, context: ctx });
        if (input.code === '123456') return { signedIn: true, needsCode: false, resumeUrl: null };
        if (input.code !== undefined) return { signedIn: false, needsCode: false, resumeUrl: null };
        if (input.username === 'otp@example.com') {
          return { signedIn: false, needsCode: true, resumeUrl: 'https://www.konga.com/account/login/otp' };
        }
        if (input.username === 'ada@example.com' && input.password === 'secret') {
          return { signedIn: true, needsCode: false, resumeUrl: null };
        }
        return { signedIn: false, needsCode: false, resumeUrl: null };
      },
    } as unknown as MerchantAdapter;
    registry.register(konga);
    const jumia = {
      id: 'jumia',
      modes: ['browser'],
      rails: ['card'],
      allowlist: ['jumia.com.ng'],
      async signIn(input: Record<string, unknown>, ctx: MerchantContext) {
        calls.push({ input, context: ctx });
        if (input.username === 'ada@example.com' && input.password === 'secret') {
          return { signedIn: true, needsCode: false, resumeUrl: null };
        }
        return { signedIn: false, needsCode: false, resumeUrl: null };
      },
    } as unknown as MerchantAdapter;
    registry.register(jumia);

    db = new Store(path.join(directory, 'commerce', 'signin.db'));
    const developer = await db.registerDeveloper({ name: 'Konga', testMode: true });
    apiKey = developer.apiKey;

    const webDir = path.join(directory, 'web');
    await mkdir(webDir, { recursive: true });
    await writeFile(path.join(webDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
    api = createApiServer({
      store: db,
      registry,
      userSalt: 'u'.repeat(40),
      approvalSecret: 'a'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test',
      caps: () => caps,
      web: webAppAt(webDir),
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const post = (pathname: string, body: unknown) =>
    fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(body),
    });

  it('makes a sign-in link, serves the page and reports the link open', async () => {
    const made = await post('/v1/sessions/konga/signin', { user_ref: 'photon:+2348000000000', city: 'Abuja' });
    assert.equal(made.status, 200);
    const link = (await made.json()) as { merchant: string; signin_url: string; expires_at: string; instruction: string };
    assert.equal(link.merchant, 'konga');
    assert.match(link.signin_url, /^https:\/\/review\.bailey\.test\/signin\/konga\/[a-f0-9]{32}$/);
    assert.ok(Date.parse(link.expires_at) > Date.now());
    assert.match(link.instruction, /password/i);
    const token = link.signin_url.split('/').pop() as string;

    const page = await fetch(`${baseUrl}/signin/konga/${token}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<div id="root">/);

    const data = await fetch(`${baseUrl}/signin/konga/${token}/data`);
    assert.equal(data.status, 200);
    const open = (await data.json()) as { valid: boolean; merchant: string };
    assert.equal(open.valid, true);
    assert.equal(open.merchant, 'konga');
  });

  it('signs in with the password, never returns it, and spends the link', async () => {
    const made = await post('/v1/sessions/konga/signin', { user_ref: 'photon:+2348000000000' });
    const token = ((await made.json()) as { signin_url: string }).signin_url.split('/').pop() as string;

    const signed = await post(`/signin/konga/${token}`, { username: 'ada@example.com', password: 'secret' });
    assert.equal(signed.status, 200);
    const text = await signed.text();
    assert.ok(!text.includes('secret'));
    const body = JSON.parse(text) as { signed_in: boolean; merchant: string };
    assert.equal(body.signed_in, true);
    assert.equal(body.merchant, 'konga');
    const last = calls.at(-1);
    assert.equal(last?.input.username, 'ada@example.com');
    assert.equal(last?.input.password, 'secret');
    assert.equal(last?.context.city, 'Lagos');

    const again = await fetch(`${baseUrl}/signin/konga/${token}/data`);
    assert.equal(again.status, 410);
  });

  it('asks for the one-time code and finishes with it', async () => {
    const made = await post('/v1/sessions/konga/signin', { user_ref: 'photon:+2348000000000' });
    const token = ((await made.json()) as { signin_url: string }).signin_url.split('/').pop() as string;

    const first = await post(`/signin/konga/${token}`, { username: 'otp@example.com', password: 'secret' });
    assert.equal(first.status, 200);
    const asked = (await first.json()) as { signed_in: boolean; needs_code: boolean; message: string };
    assert.equal(asked.signed_in, false);
    assert.equal(asked.needs_code, true);

    const second = await post(`/signin/konga/${token}`, { code: '123456' });
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { signed_in: boolean }).signed_in, true);
    const last = calls.at(-1);
    assert.equal(last?.input.code, '123456');
    assert.equal(last?.input.resumeUrl, 'https://www.konga.com/account/login/otp');
  });

  it('refuses a Jumia sign-in link while Jumia is switched off', async () => {
    const made = await post('/v1/sessions/jumia/signin', { user_ref: 'photon:+2348000000000' });
    assert.equal(made.status, 403);
    const body = (await made.json()) as { error: string; message: string };
    assert.equal(body.error, 'merchant_blocked');
    assert.match(body.message, /Jumia is switched off/);
  });

  it('makes a Jumia sign-in link on the same page and signs in with it when Jumia is turned on', async () => {
    process.env.JUMIA_ENABLED = 'true';
    try {
      const made = await post('/v1/sessions/jumia/signin', { user_ref: 'photon:+2348000000000' });
      assert.equal(made.status, 200);
      const link = (await made.json()) as { merchant: string; signin_url: string; instruction: string };
      assert.equal(link.merchant, 'jumia');
      assert.match(link.signin_url, /^https:\/\/review\.bailey\.test\/signin\/jumia\/[a-f0-9]{32}$/);
      assert.match(link.instruction, /Jumia/);
      const token = link.signin_url.split('/').pop() as string;

      const page = await fetch(`${baseUrl}/signin/jumia/${token}`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<div id="root">/);

      const signed = await post(`/signin/jumia/${token}`, { username: 'ada@example.com', password: 'secret' });
      assert.equal(signed.status, 200);
      const body = (await signed.json()) as { signed_in: boolean; merchant: string };
      assert.equal(body.signed_in, true);
      assert.equal(body.merchant, 'jumia');
      const last = calls.at(-1);
      assert.equal(last?.input.username, 'ada@example.com');
      assert.equal(last?.context.city, 'Lagos');
    } finally {
      delete process.env.JUMIA_ENABLED;
    }
  });

  it('returns Bailey\'s sign-in link when Konga needs a login, not Konga\'s own page', async () => {
    const quoted = await post('/v1/quote', {
      item_id: 'konga:battery-1',
      user_ref: 'photon:+2348000000099',
      delivery: { type: 'coordinates', latitude: 6.5, longitude: 7.5 },
    });
    assert.equal(quoted.ok, false);
    const body = (await quoted.json()) as { login_url?: string; reconnect_url?: string; signin?: { open?: string } };
    assert.match(body.login_url ?? '', /^https:\/\/review\.bailey\.test\/signin\/konga\/[a-f0-9]{32}$/);
    assert.equal(body.reconnect_url, body.login_url);
    assert.equal(body.signin?.open, body.login_url);
    assert.doesNotMatch(body.login_url ?? '', /konga\.com/);
  });

  it('mints the sign-in link for the caller, never for a hash the merchant error names', async () => {
    const quoteFor = (userRef: string) => post('/v1/quote', {
      item_id: 'konga:battery-1',
      user_ref: userRef,
      delivery: { type: 'coordinates', latitude: 6.5, longitude: 7.5 },
    });
    // A live link already exists for one person (A).
    const madeA = await post('/v1/sessions/konga/signin', { user_ref: 'photon:+2348000000001' });
    const linkA = ((await madeA.json()) as { signin_url: string }).signin_url;
    const tokenA = linkA.split('/').pop() as string;
    const quotedA = await quoteFor('photon:+2348000000001');
    assert.equal(quotedA.ok, false);
    const hashA = lastQuoteHash;
    assert.ok(hashA !== null && hashA !== '');
    // The merchant names A's hash on the error raised for B's quote.
    leakedHash = hashA;
    try {
      const quotedB = await quoteFor('photon:+2348000000002');
      assert.equal(quotedB.ok, false);
      const hashB = lastQuoteHash;
      assert.ok(hashB !== null && hashB !== hashA, 'B is a different person');
      const body = (await quotedB.json()) as { login_url?: string; user_ref_hash?: string };
      assert.equal(body.user_ref_hash, undefined, 'the hash never goes back on the wire');
      const tokenB = String(body.login_url ?? '').split('/').pop() as string;
      assert.match(tokenB, /^[a-f0-9]{32}$/);
      assert.notEqual(tokenB, tokenA, 'the other person’s live link is never handed out');
      // The link B received signs in for B, not for A.
      const signed = await post(`/signin/konga/${tokenB}`, { username: 'ada@example.com', password: 'secret' });
      assert.equal(signed.status, 200);
      assert.equal(calls.at(-1)?.context.userId, hashB);
      // A's own link still belongs to A and was not spent by B's quote.
      const stillOpen = await fetch(`${baseUrl}/signin/konga/${tokenA}/data`);
      assert.equal(stillOpen.status, 200);
    } finally {
      leakedHash = null;
    }
  });

  it('refuses wrong details and expired links', async () => {
    const made = await post('/v1/sessions/konga/signin', { user_ref: 'photon:+2348000000000' });
    const token = ((await made.json()) as { signin_url: string }).signin_url.split('/').pop() as string;

    const wrong = await post(`/signin/konga/${token}`, { username: 'ada@example.com', password: 'nope' });
    assert.equal(wrong.ok, false);
    const refused = (await wrong.json()) as { message: string };
    assert.match(refused.message, /did not sign in/i);

    const missing = await post('/signin/konga/00000000000000000000000000000000', { username: 'a', password: 'b' });
    assert.equal(missing.status, 404);
    const closed = await fetch(`${baseUrl}/signin/konga/00000000000000000000000000000000/data`);
    assert.equal(closed.status, 410);
  });
});
