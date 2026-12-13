/**
 * Which way we can reach a store, decided before we accept an intent.
 *
 * Four answers, cheapest and most reliable first: a store that speaks UCP, a
 * store we wrote an adapter for, a store we can only reach by driving it in a
 * browser, and a store we cannot reach at all. The point of asking first is that
 * "buy this for me" either has a way to happen or says why it does not, instead
 * of failing halfway through a checkout.
 */
import { AdapterRegistry, type MerchantAdapter } from '../core/merchant.ts';
import { CommerceError } from '../core/errors.ts';
import { discoverUcp, type UcpProfile } from './ucp/client.ts';

export type ReachTier = 'ucp' | 'adapter' | 'browser' | 'unsupported';

export interface Reachable {
  readonly tier: ReachTier;
  /** Always an https origin with no trailing slash. */
  readonly origin: string;
  readonly host: string;
  /** The page the intent named, when it named one. */
  readonly url?: string;
  /** Present on the `ucp` tier. */
  readonly ucp?: UcpProfile;
  /** Present on the `adapter` tier. */
  readonly adapter?: MerchantAdapter;
  /** Why this store is unsupported, in words a person can act on. */
  readonly reason?: string;
}

export interface ResolverOptions {
  readonly adapters?: AdapterRegistry;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** How long a profile answer is reused. A store rarely changes its protocol. */
  readonly cacheSeconds?: number;
  readonly now?: () => number;
}

interface Cached {
  readonly profile: UcpProfile | null;
  readonly expiresAt: number;
}

const HOST = /^(?:[a-z0-9]|[a-z0-9-]{0,61}[a-z0-9])(?:\.(?:[a-z0-9]|[a-z0-9-]{0,61}[a-z0-9]))+$/i;

/**
 * Read a store address the way a person types it: a bare host, a host with a
 * path, or a full URL. Everything else is refused rather than guessed at.
 */
export function storeAddress(input: string): { origin: string; host: string; url?: string } {
  const raw = input.trim();
  if (raw === '') throw new CommerceError('invalid_input', 'say which store, as a name or a link');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CommerceError('invalid_input', `${input} is not a store address`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CommerceError('invalid_input', 'a store address has to be a web address');
  }
  const host = url.hostname.toLowerCase();
  if (!HOST.test(host)) throw new CommerceError('invalid_input', `${input} is not a store address`);
  // A person pasting a plain-http link means a real store, so it is read over
  // https. A loopback address is how a fixture store is served, and stays as it
  // was typed.
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (url.protocol === 'http:' && !loopback) url.protocol = 'https:';
  const origin = `${url.protocol}//${url.host}`;
  const named = url.pathname !== '/' || url.search !== '';
  return { origin, host, ...(named ? { url: `${origin}${url.pathname}${url.search}` } : {}) };
}

export class StoreResolver {
  readonly #options: ResolverOptions;
  readonly #cache = new Map<string, Cached>();

  constructor(options: ResolverOptions = {}) {
    this.#options = options;
  }

  /**
   * The first tier that can reach this store. A store the person named by a
   * product page keeps that page, because the browser tier needs it.
   */
  async resolve(input: string): Promise<Reachable> {
    const { origin, host, url } = storeAddress(input);

    const profile = await this.#profile(origin);
    if (profile) return { tier: 'ucp', origin, host, ...(url ? { url } : {}), ucp: profile };

    const adapter = this.#adapter(host);
    if (adapter) return { tier: 'adapter', origin, host, ...(url ? { url } : {}), adapter };

    const reachable = await this.#servesHtml(url ?? origin);
    if (reachable) return { tier: 'browser', origin, host, ...(url ? { url } : {}) };

    return {
      tier: 'unsupported',
      origin,
      host,
      ...(url ? { url } : {}),
      reason: 'this store did not answer, and it does not publish a way to shop it without a person at the screen',
    };
  }

  /** The adapter whose allowlist covers this host, so a typed path beats a generic one. */
  #adapter(host: string): MerchantAdapter | null {
    for (const adapter of this.#options.adapters?.list() ?? []) {
      if (adapter.allowlist.some((entry) => host === entry.toLowerCase() || host.endsWith(`.${entry.toLowerCase()}`))) {
        return adapter;
      }
    }
    return null;
  }

  async #profile(origin: string): Promise<UcpProfile | null> {
    const now = this.#options.now?.() ?? Date.now();
    const cached = this.#cache.get(origin);
    if (cached && cached.expiresAt > now) return cached.profile;
    let profile: UcpProfile | null = null;
    try {
      profile = await discoverUcp(origin, {
        ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
        ...(this.#options.timeoutMs ? { timeoutMs: this.#options.timeoutMs } : {}),
      });
    } catch {
      // A profile that cannot be parsed is not a store that speaks UCP; the
      // browser is still worth trying.
      profile = null;
    }
    this.#cache.set(origin, { profile, expiresAt: now + (this.#options.cacheSeconds ?? 600) * 1000 });
    return profile;
  }

  /** Does this address serve a page a browser could drive, or only an API? */
  async #servesHtml(url: string): Promise<boolean> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 8_000);
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'text/html,application/xhtml+xml' },
        signal: controller.signal,
        redirect: 'follow',
      });
      if (!response.ok) return false;
      const type = response.headers.get('content-type') ?? '';
      return type.includes('text/html') || type.includes('application/xhtml');
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
