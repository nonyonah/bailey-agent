/**
 * A browser that runs somewhere else.
 *
 * The provider interface already opens one context per run and closes it after,
 * so a hosted browser is the same code path with a different way of getting a
 * `Browser`: connect over CDP instead of launching. Two ways to say where:
 *
 * - `COMMERCE_BROWSER_CDP_URL` — any provider that hands out a CDP websocket
 *   (Steel, Hyperbrowser, Kernel, a container we run ourselves).
 * - `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID` — Browserbase opens a
 *   session per run and expects to be told when it is done with it.
 * - `KERNEL_API_KEY` — Kernel opens a session per run the same way, and its
 *   browsers are the ones that get past a store that refuses a datacenter.
 *
 * Unset means the local Playwright launch, which is what development uses.
 */
import { chromium, type Browser } from 'playwright';
import { CommerceError } from '../core/errors.ts';

const BROWSERBASE_API = 'https://api.browserbase.com/v1';
const KERNEL_API = 'https://api.onkernel.com';

export interface BrowserbaseCredentials {
  readonly apiKey: string;
  readonly projectId: string;
}

/**
 * Open one Browserbase session and connect to it. Closing the browser releases
 * the session, so a run that throws does not leave a billed browser behind.
 */
export async function connectBrowserbase(credentials: BrowserbaseCredentials): Promise<Browser> {
  const created = await fetch(`${BROWSERBASE_API}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bb-api-key': credentials.apiKey },
    body: JSON.stringify({ projectId: credentials.projectId }),
  }).catch(() => null);
  if (!created || !created.ok) {
    const detail = created ? (await created.text().catch(() => '')).slice(0, 200) : '';
    throw new CommerceError('rail_unavailable', `the hosted browser did not open a session${detail ? `: ${detail}` : ''}`);
  }
  const session = (await created.json()) as { id?: string; connectUrl?: string };
  if (!session.connectUrl) throw new CommerceError('rail_unavailable', 'the hosted browser opened a session with no way to reach it');

  const browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 30_000 });
  const close = browser.close.bind(browser);
  browser.close = async () => {
    await close().catch(() => undefined);
    if (!session.id) return;
    await fetch(`${BROWSERBASE_API}/sessions/${session.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bb-api-key': credentials.apiKey },
      body: JSON.stringify({ status: 'REQUEST_RELEASE' }),
    }).catch(() => undefined);
  };
  return browser;
}

export interface KernelCredentials {
  readonly apiKey: string;
  /** Tests only: the CDP connection, so a session can be exercised without one. */
  readonly connect?: (cdpWsUrl: string) => Promise<Browser>;
  readonly fetchImpl?: typeof fetch;
  /** Kernel's anti-bot handling, which is the reason to use it on a store like Jumia. */
  readonly stealth?: boolean;
  /**
   * Kernel's managed challenge solving and proxy. A store behind Cloudflare (Jumia
   * answers `cf-mitigated: challenge`) needs both: the challenge solved, and traffic
   * leaving from Kernel's managed proxy rather than a bare datacenter IP.
   */
  readonly challengeHandling?: boolean;
  readonly headless?: boolean;
  /** Inactivity timeout: a run that hangs should not hold a browser for an hour. */
  readonly timeoutSeconds?: number;
}

/**
 * Open one Kernel browser and connect to it. Kernel bills by the session, so the
 * session is deleted the moment the browser closes — including when the run threw.
 */
export async function connectKernel(credentials: KernelCredentials): Promise<Browser> {
  const doFetch = credentials.fetchImpl ?? fetch;
  const created = await doFetch(`${KERNEL_API}/browsers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credentials.apiKey}` },
    body: JSON.stringify({
      headless: credentials.headless ?? true,
      stealth: credentials.stealth ?? true,
      ...(credentials.challengeHandling === false
        ? {}
        : { challenge_handling: { enabled: true }, proxy: { mode: 'auto' } }),
      timeout_seconds: credentials.timeoutSeconds ?? 300,
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => {
    throw new CommerceError(
      'rail_unavailable',
      `Kernel could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`,
    );
  });
  const body = (await created.json().catch(() => ({}))) as { session_id?: string; cdp_ws_url?: string; message?: string };
  if (!created.ok) {
    throw new CommerceError('rail_unavailable', `Kernel refused a browser session: ${body.message ?? `HTTP ${created.status}`}`);
  }
  if (!body.session_id || !body.cdp_ws_url) {
    throw new CommerceError('rail_unavailable', 'Kernel answered without a session or a CDP socket');
  }

  const connect = credentials.connect ?? ((url: string) => chromium.connectOverCDP(url, { timeout: 30_000 }));
  const browser = await connect(body.cdp_ws_url);
  const sessionId = body.session_id;
  const close = browser.close.bind(browser);
  browser.close = async () => {
    await close().catch(() => undefined);
    await doFetch(`${KERNEL_API}/browsers/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${credentials.apiKey}` },
    }).catch(() => undefined);
  };
  return browser;
}

/** How to reach a browser, or null for a local launch. */
export function browserFromEnv(env: NodeJS.ProcessEnv = process.env): (() => Promise<Browser>) | null {
  const cdpUrl = String(env.COMMERCE_BROWSER_CDP_URL ?? '').trim();
  if (cdpUrl) {
    if (!/^wss?:\/\//.test(cdpUrl)) throw new Error('COMMERCE_BROWSER_CDP_URL must be a ws:// or wss:// endpoint');
    return () => chromium.connectOverCDP(cdpUrl, { timeout: 30_000 });
  }
  const kernelKey = String(env.KERNEL_API_KEY ?? '').trim();
  if (kernelKey) {
    return () => connectKernel({
      apiKey: kernelKey,
      ...(env.KERNEL_STEALTH === 'false' ? { stealth: false } : {}),
      ...(env.KERNEL_CHALLENGE_HANDLING === 'false' ? { challengeHandling: false } : {}),
      ...(env.KERNEL_HEADLESS === 'false' ? { headless: false } : {}),
    });
  }
  const apiKey = String(env.BROWSERBASE_API_KEY ?? '').trim();
  const projectId = String(env.BROWSERBASE_PROJECT_ID ?? '').trim();
  if (apiKey && projectId) return () => connectBrowserbase({ apiKey, projectId });
  if (apiKey || projectId) throw new Error('set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID together, or neither');
  return null;
}
