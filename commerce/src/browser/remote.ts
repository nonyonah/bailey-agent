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
 *
 * Unset means the local Playwright launch, which is what development uses.
 */
import { chromium, type Browser } from 'playwright';
import { CommerceError } from '../core/errors.ts';

const BROWSERBASE_API = 'https://api.browserbase.com/v1';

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

/** How to reach a browser, or null for a local launch. */
export function browserFromEnv(env: NodeJS.ProcessEnv = process.env): (() => Promise<Browser>) | null {
  const cdpUrl = String(env.COMMERCE_BROWSER_CDP_URL ?? '').trim();
  if (cdpUrl) {
    if (!/^wss?:\/\//.test(cdpUrl)) throw new Error('COMMERCE_BROWSER_CDP_URL must be a ws:// or wss:// endpoint');
    return () => chromium.connectOverCDP(cdpUrl, { timeout: 30_000 });
  }
  const apiKey = String(env.BROWSERBASE_API_KEY ?? '').trim();
  const projectId = String(env.BROWSERBASE_PROJECT_ID ?? '').trim();
  if (apiKey && projectId) return () => connectBrowserbase({ apiKey, projectId });
  if (apiKey || projectId) throw new Error('set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID together, or neither');
  return null;
}
