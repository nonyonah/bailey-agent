/**
 * A browser that runs somewhere else, and the session it costs.
 *
 * Kernel (like Browserbase before it) opens one browser per run and bills for it,
 * so the two things worth proving are that the request is what Kernel documents —
 * a bearer key, stealth on — and that the session is released the moment the run's
 * browser closes, including when the run threw.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { browserFromEnv, connectKernel } from '../src/browser/remote.ts';
import { CommerceError } from '../src/core/errors.ts';

interface Call {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body: string | null;
}

/** Kernel's two endpoints, as they answered in the docs, and what was asked of them. */
function kernel(options: { fail?: { status: number; body: unknown }; noSocket?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      authorization: headers.authorization ?? null,
      body: init.body === undefined ? null : String(init.body),
    });
    if (options.fail) {
      return new Response(JSON.stringify(options.fail.body), { status: options.fail.status, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/browsers')) {
      return new Response(JSON.stringify({
        session_id: 'sess_htzv5orfit78e1m2biiifpbv',
        ...(options.noSocket ? {} : { cdp_ws_url: 'wss://proxy.yul-upbeat-herschel.onkernel.com:8443/browser/cdp?jwt=abc' }),
        browser_live_view_url: null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** A browser that records being closed, so the session release can be observed. */
function fakeBrowser(closed: string[]) {
  return {
    async close() {
      closed.push('closed');
    },
  } as unknown as Browser;
}

describe('opening a Kernel browser for a run', () => {
  it('asks for a stealth session with the key, and releases it when the browser closes', async () => {
    const { fetchImpl, calls } = kernel();
    const closed: string[] = [];
    const seen: string[] = [];
    const browser = await connectKernel({
      apiKey: 'kernel-key',
      fetchImpl,
      connect: async (url) => {
        seen.push(url);
        return fakeBrowser(closed);
      },
    });

    const create = calls[0]!;
    assert.equal(create.url, 'https://api.onkernel.com/browsers');
    assert.equal(create.method, 'POST');
    assert.equal(create.authorization, 'Bearer kernel-key');
    const body = JSON.parse(String(create.body)) as Record<string, unknown>;
    assert.equal(body.stealth, true, 'a store that refuses a datacenter needs this');
    assert.deepEqual(body.challenge_handling, { enabled: true }, 'Jumia answers a Cloudflare challenge');
    assert.deepEqual(body.proxy, { mode: 'auto' }, 'and it must not leave from a bare datacenter IP');
    assert.equal(body.headless, true);
    assert.equal(body.timeout_seconds, 300);

    assert.deepEqual(seen, ['wss://proxy.yul-upbeat-herschel.onkernel.com:8443/browser/cdp?jwt=abc']);
    assert.deepEqual(calls.map((call) => call.method), ['POST'], 'nothing is released before the run ends');

    await browser.close();
    assert.deepEqual(closed, ['closed'], 'the connection is closed as usual');
    const release = calls[1]!;
    assert.equal(release.method, 'DELETE');
    assert.equal(release.url, 'https://api.onkernel.com/browsers/sess_htzv5orfit78e1m2biiifpbv');
    assert.equal(release.authorization, 'Bearer kernel-key');
  });

  it('states a refused session plainly and never connects', async () => {
    const { fetchImpl } = kernel({ fail: { status: 402, body: { message: 'insufficient credit' } } });
    let connected = false;
    await assert.rejects(
      () => connectKernel({ apiKey: 'kernel-key', fetchImpl, connect: async () => { connected = true; return fakeBrowser([]); } }),
      (error: unknown) => {
        assert.ok(error instanceof CommerceError);
        assert.equal(error.code, 'rail_unavailable');
        assert.match(error.message, /insufficient credit/);
        return true;
      },
    );
    assert.equal(connected, false);
  });

  it('can be asked for a plain session, without challenge handling', async () => {
    const { fetchImpl, calls } = kernel();
    await connectKernel({ apiKey: 'kernel-key', fetchImpl, challengeHandling: false, connect: async () => fakeBrowser([]) });
    const body = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>;
    assert.equal('challenge_handling' in body, false);
    assert.equal('proxy' in body, false);
  });
  it('refuses a session that comes back without a socket', async () => {
    const { fetchImpl } = kernel({ noSocket: true });
    await assert.rejects(
      () => connectKernel({ apiKey: 'kernel-key', fetchImpl, connect: async () => fakeBrowser([]) }),
      /without a session or a CDP socket/,
    );
  });
});

describe('choosing where a browser runs', () => {
  it('routes runs through Kernel when its key is set', () => {
    // The launcher opens nothing until a run calls it, so asking for one here is
    // free; the session itself is covered above, without a network.
    const launch = browserFromEnv({ KERNEL_API_KEY: 'kernel-key' });
    assert.equal(typeof launch, 'function', 'a launcher exists once the key does');
  });

  it('prefers an explicit CDP endpoint, and takes Browserbase when Kernel is absent', () => {
    assert.ok(browserFromEnv({ COMMERCE_BROWSER_CDP_URL: 'wss://browser.example/cdp', KERNEL_API_KEY: 'k' }));
    assert.ok(browserFromEnv({ BROWSERBASE_API_KEY: 'bb', BROWSERBASE_PROJECT_ID: 'proj' }));
    assert.equal(browserFromEnv({}), null, 'no configuration means the local launch');
  });

  it('refuses a CDP endpoint that is not a socket', () => {
    assert.throws(() => browserFromEnv({ COMMERCE_BROWSER_CDP_URL: 'https://browser.example' }), /ws:\/\/ or wss:\/\//);
  });
});
