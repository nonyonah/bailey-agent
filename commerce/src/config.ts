/**
 * One place that turns the environment into a running system.
 *
 * The API and the worker boot from the same function, so they cannot disagree
 * about the database, the salt, the caps or which merchants exist. Nothing here
 * has a default that would move money: a missing salt or approval secret stops
 * the boot rather than guessing one, and a rail refuses a live key on its own.
 */
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { AdapterRegistry, type MerchantContext, type SearchInput } from './core/merchant.ts';
import { assertCaps, type Caps } from './core/limits.ts';
import { parseMoney, type Money } from './core/money.ts';
import { Store } from './core/store.ts';
import { CommerceError } from './core/errors.ts';
import { MerchantQueue } from './jobs/queue.ts';
import { WebhookSender } from './api/webhooks.ts';
import { PlaywrightProvider, SqlSessionStore, sessionKeyFromEnv } from './browser/session.ts';
import { browserFromEnv } from './browser/remote.ts';
import { JumiaAdapter } from './merchants/jumia/adapter.ts';
import { KongaAdapter } from './merchants/konga/adapter.ts';
import { CinemaAdapter } from './merchants/cinema/adapter.ts';

import { ChowdeckAdapter } from './merchants/chowdeck/adapter.ts';
import { OpencommerceAdapter } from './merchants/opencommerce/adapter.ts';
import { OpencommerceClient } from './merchants/opencommerce/client.ts';
import { CrossmintAdapter } from './merchants/crossmint/adapter.ts';
import { CrossmintCheckoutsClient } from './merchants/crossmint/client.ts';
import { Channel3Adapter } from './merchants/channel3/adapter.ts';
import { Channel3Client } from './merchants/channel3/client.ts';
import { ShopifyCatalogAdapter } from './merchants/shopify/adapter.ts';
import { ShopifyCatalogClient } from './merchants/shopify/catalog.ts';
import { combinedCatalogue, type CatalogueSource } from './merchants/catalogue.ts';
import { AGENT_PROFILE_PATH } from './merchants/ucp/profile.ts';
import { CrossmintVault } from './payments/crossmint.ts';
import { DisabledVault } from './payments/vault.ts';
import { crossmintJwks as crossmintJwksDocument, signCrossmintJwt } from './payments/crossmintjwt.ts';
import { CHOWDECK_CALLBACK_PATH } from './merchants/chowdeck/oauth.ts';
import { ChowdeckConnections } from './merchants/chowdeck/connection.ts';
import { CHOWDECK_PRODUCTION, CHOWDECK_SANDBOX, type ChowdeckEnvironment } from './merchants/chowdeck/oauth.ts';
import { jforceFromEnv, type AffiliateConfig } from './merchants/jumia/affiliate.ts';
import { AgentcardVaultSessions, vaultSessionsFromEnv } from './payments/vaultsession.ts';
import { AgentcardVaultPresets, vaultPresetsFromEnv } from './payments/vaultpreset.ts';
import { AgentcardVaultCheckouts, vaultCheckoutsFromEnv } from './payments/vaultcheckout.ts';
import { vaultFromEnv, type CardVault } from './payments/vault.ts';
import { MarketRate, fxTtlMs, pinnedRate, type FxRate } from './core/fx.ts';
import { purchasesFromEnv, type UcpPurchases } from './payments/sapiom.ts';
import { payoutFromEnv, type PayoutRail } from './payments/rails.ts';
import { StockCatalogue } from './stocks/api.ts';
import { BaseChain, type ChainReader } from './stocks/chain.ts';
import { dexFromEnv, type StockDex } from './stocks/dex.ts';
import { flag, stockRulesFromEnv, type StockRules } from './stocks/limits.ts';
import { privySignerFromEnv } from './stocks/signer.ts';
import type { StockSigner } from './stocks/buy.ts';
import { CoinGeckoStocks, categoriesFromEnv } from './stocks/coingecko.ts';
import { Jupiter } from './stocks/jupiter.ts';
import { SolanaCluster } from './stocks/solana.ts';
import { solanaSignerFromEnv } from './stocks/solanasign.ts';
import { gateFromEnv, type LiquidityGate, type SolanaSigner } from './stocks/solanabuy.ts';

export interface RuntimeConfig {
  readonly store: Store;
  readonly registry: AdapterRegistry;
  /** The browser every adapter and the page quote share. */
  readonly provider: PlaywrightProvider;
  readonly queue: MerchantQueue;
  readonly webhooks: WebhookSender;
  /** Salt for end-user references. Never logged, never in the database. */
  readonly userSalt: string;
  /** HMAC secret the review site signs approvals with. */
  readonly approvalSecret: string;
  readonly reviewBaseUrl: string;
  readonly caps: Caps;
  readonly host: string;
  readonly port: number;
  readonly affiliate: AffiliateConfig | null;
  /** The card vault. Off unless the operator sets COMMERCE_CARD_VAULT=sapiom. */
  readonly vault: CardVault;
  /** The public JWKS our Crossmint user JWTs verify against, when the signing key is set. */
  readonly crossmintJwks?: { readonly keys: ReadonlyArray<Record<string, unknown>> };
  /** The naira-per-dollar rate the caps, the card limit and the search convert at. */
  readonly fx: FxRate;
  /** Agentcard Vault sessions: the person's own card, stored once. Null without credentials. */
  readonly vaultSessions: AgentcardVaultSessions | null;
  /** The vault's presets, where a person's card limit lives. */
  readonly vaultPresets: AgentcardVaultPresets | null;
  /** The vault's checkout authorizations, which let that card pay a store's own checkout. */
  readonly vaultCheckouts: AgentcardVaultCheckouts | null;
  /** Agentcard's webhook signing secret, when the operator registered an endpoint. */
  readonly vaultWebhook: { readonly secret: string; readonly clientId: string | null } | null;
  /** Buying at a store that speaks UCP, when the operator set a vault user key. */
  readonly payments: UcpPurchases | null;
  /** Paying a merchant's transfer instruction, when the operator set a payout rail. */
  readonly payout: PayoutRail | null;
  /** Tokenized-stock DCA: the rules, the catalogue and the two transports it needs. */
  readonly stocks: StockRuntime;
  /** The remote MCP endpoint, when a browser client should reach it by URL. */
  readonly mcpHttp: McpHttpRuntime | null;
  /** A store a person connects with OAuth, when the deployment can name a client. */
  readonly chowdeck: ChowdeckConnections | null;
  /**
   * Whether a visitor may mint a test-mode key from the API itself. On by default
   * only on the mock network, where nothing a key can reach spends money.
   */
  readonly signup: SignupPolicy;
}

export interface McpHttpRuntime {
  /** Where the endpoint is reachable from the internet, https and without a trailing slash. */
  readonly publicUrl: string;
  /** The Clerk instance that signs people in. */
  readonly clerk: { readonly issuer: string; readonly audience?: string; readonly jwksUrl?: string };
  /**
   * One Clerk OAuth application this server owns. With it, the endpoint registers
   * clients itself and nobody has to paste a client id and secret; without it, the
   * endpoint still works, but each person has to bring their own.
   */
  readonly oauthClient: { readonly clientId: string; readonly clientSecret: string } | null;
  /**
   * Guest sessions: a person connects without an account. Only ever on a
   * deployment where nothing can spend real money.
   */
  readonly guest: { readonly secret: string; readonly ttlSeconds?: number } | null;
}

export interface StockRuntime {
  readonly rules: StockRules;
  readonly catalogue: StockCatalogue;
  readonly dex: StockDex;
  readonly chain: ChainReader;
  /** Null on the mock network, or when no signing key was configured. */
  readonly signer: StockSigner | null;
  /** The Solana rail: tokenized stocks from CoinGecko, filled through Jupiter. */
  readonly solana: SolanaStockRail;
  /**
   * Whether Solana is in use at all. Off unless the operator turns it on
   * (`COMMERCE_SOLANA_ENABLED=true`): the product runs on Base alone, and every
   * Solana path — stocks, wallet, transfers and swaps — refuses with that reason.
   */
  readonly solanaEnabled: boolean;
}

export interface SolanaStockRail {
  readonly stocks: CoinGeckoStocks;
  readonly jupiter: Jupiter;
  readonly cluster: SolanaCluster;
  /** Null when no Solana key was configured; the mock network still works without one. */
  readonly signer: SolanaSigner | null;
  readonly gate: LiquidityGate;
}

/**
 * The remote endpoint a browser client connects to. Off unless both the public
 * URL and the Clerk instance are set, because half of it is a server anyone could
 * call with no way to tell who is calling.
 */
/**
 * Sign-up is closed unless an operator says otherwise, and that holds wherever the
 * money is real. `open` is for a demonstration on the test network; `secret` mints
 * keys for whoever presents COMMERCE_SIGNUP_SECRET, and works on any network
 * because the secret, not the network, is what guards it.
 */
export type SignupMode = 'closed' | 'secret' | 'open';

export interface SignupPolicy {
  readonly mode: SignupMode;
  /** The operator's sign-up secret, when the mode is `secret`. Never logged. */
  readonly secret: string | null;
}

export function signupFromEnv(env: NodeJS.ProcessEnv, network: 'sepolia' | 'mainnet'): SignupPolicy {
  const raw = String(env.COMMERCE_SIGNUP ?? '').trim().toLowerCase();
  const secret = String(env.COMMERCE_SIGNUP_SECRET ?? '').trim();
  if (raw === 'secret' || raw === 'gated' || raw === 'invite') {
    // A gate with no key is not a gate: fall back to closed rather than open.
    return secret.length >= 32 ? { mode: 'secret', secret } : { mode: 'closed', secret: null };
  }
  if (raw === '' || raw === '0' || raw === 'false' || raw === 'no' || raw === 'off' || raw === 'closed') {
    return { mode: 'closed', secret: null };
  }
  const asked = raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on' || raw === 'open';
  // A mainnet deployment never mints keys for anyone who can reach it.
  return { mode: asked && network === 'sepolia' ? 'open' : 'closed', secret: null };
}

/**
 * Guest sessions are for a sandbox: on by default where the network is mocked, off
 * where a rail can move real money, and never available without a secret to sign
 * the tokens with.
 */
export function guestFromEnv(env: NodeJS.ProcessEnv, publicUrl: string): { secret: string; ttlSeconds?: number } | null {
  const raw = String(env.COMMERCE_MCP_GUEST ?? '').trim().toLowerCase();
  const network = String(env.NETWORK ?? 'sepolia').trim().toLowerCase();
  const wanted = raw === '' ? network === 'sepolia' : raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
  if (!wanted) return null;
  // The approval secret is already required at boot; deriving from it keeps one
  // more secret out of the environment and still separates the two purposes.
  const secret = `${publicUrl}|guest-tokens|${String(env.COMMERCE_APPROVAL_SECRET ?? '').trim()}`;
  if (secret.length < 40) return null;
  return { secret };
}

/**
 * Chowdeck's MCP, when this deployment can name a client.
 *
 * The client id is either a configured client from Chowdeck or the URL of the
 * metadata document this API serves, so without a public url there is nothing to
 * name and the connection stays off.
 */
/** Which Chowdeck this deployment is pointed at: production only when it says so. */
export function chowdeckEnvironmentFromEnv(env: NodeJS.ProcessEnv): ChowdeckEnvironment {
  return String(env.CHOWDECK_ENV ?? '').trim().toLowerCase() === 'production' ? CHOWDECK_PRODUCTION : CHOWDECK_SANDBOX;
}

export function chowdeckFromEnv(env: NodeJS.ProcessEnv, store: Store): ChowdeckConnections | null {
  const publicUrl = String(env.COMMERCE_MCP_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
  const configured = String(env.CHOWDECK_CLIENT_ID ?? '').trim();
  const clientId = configured !== '' ? configured : publicUrl !== '' ? `${publicUrl}/oauth/client-metadata.json` : '';
  const redirectUri = String(env.CHOWDECK_REDIRECT_URI ?? '').trim()
    || (publicUrl !== '' ? `${publicUrl}${CHOWDECK_CALLBACK_PATH}` : '');
  if (clientId === '' || redirectUri === '') return null;
  const environment = chowdeckEnvironmentFromEnv(env);
  return new ChowdeckConnections({
    store,
    key: sessionKeyFromEnv(env),
    environment,
    clientId,
    redirectUri,
  });
}

export function mcpHttpFromEnv(env: NodeJS.ProcessEnv): McpHttpRuntime | null {
  const publicUrl = String(env.COMMERCE_MCP_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
  const issuer = String(env.CLERK_ISSUER ?? '').trim().replace(/\/$/, '');
  if (publicUrl === '' && issuer === '') return null;
  // A half-configured optional surface must never stop the API the rest of the
  // product depends on: say so once and stay off.
  if (publicUrl === '' || issuer === '') {
    process.stderr.write(
      'warning: COMMERCE_MCP_PUBLIC_URL and CLERK_ISSUER must both be set; the remote MCP endpoint stays off\n',
    );
    return null;
  }
  if (!/^https:\/\/\S+$/.test(publicUrl)) {
    throw new Error('COMMERCE_MCP_PUBLIC_URL must be an https URL a browser client can reach');
  }
  if (!/^https:\/\/\S+$/.test(issuer)) {
    throw new Error('CLERK_ISSUER must be the https URL of the Clerk instance');
  }
  const audience = String(env.CLERK_MCP_AUDIENCE ?? '').trim();
  const jwksUrl = String(env.CLERK_JWKS_URL ?? '').trim();
  const clientId = String(env.CLERK_OAUTH_CLIENT_ID ?? '').trim();
  const clientSecret = String(env.CLERK_OAUTH_CLIENT_SECRET ?? '').trim();
  return {
    publicUrl,
    clerk: {
      issuer,
      ...(audience ? { audience } : {}),
      ...(jwksUrl ? { jwksUrl } : {}),
    },
    // Half of an OAuth application is worse than none: it would register clients
    // and then fail at the exchange, after the person has already signed in.
    oauthClient: clientId !== '' && clientSecret !== '' ? { clientId, clientSecret } : null,
    guest: guestFromEnv(env, publicUrl),
  };
}

function required(env: NodeJS.ProcessEnv, name: string, minLength: number): string {
  const value = env[name];
  if (typeof value !== 'string' || value.length < minLength) {
    throw new Error(`${name} is required and must be at least ${minLength} characters`);
  }
  return value;
}

function cap(env: NodeJS.ProcessEnv, name: string, fallback: string): Money {
  return parseMoney(env[name] ?? fallback, 'NGN');
}

/** Refuses a transport that is not https: a webhook or review site over http leaks the payload. */
function httpsUrl(value: string, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} is required`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${name} must be https`);
  return value.replace(/\/$/, '');
}

/**
 * A placeholder host is a link that reaches nothing, which mid-payment is worse
 * than none. The scheme is filled in first: a bare `localhost:8787` parses as a
 * URL whose hostname is empty, which would otherwise read as a real host.
 */
export function isPlaceholderHost(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  try {
    const normalised = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const host = new URL(normalised).hostname.toLowerCase();
    return host === '' || host === 'localhost' || host === '127.0.0.1' || /(^|\.)example\.(com|test|org)$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Where an approval link points.
 *
 * The approval page is served by this service, so its own public origin is the
 * review site a deployment means. A stated placeholder is the one value that
 * cannot work, so the host's own origin stands in for it when the host states one.
 */
function reviewBase(env: NodeJS.ProcessEnv): string {
  // One public base URL for every link a person opens and for the passkey's own
  // domain (its rpID and expected origin). It wins over the host the deployment
  // happens to be reachable at.
  const publicBase = (env.PUBLIC_BASE_URL ?? '').trim();
  if (publicBase !== '' && !isPlaceholderHost(publicBase)) return publicBase;
  const stated = (env.COMMERCE_REVIEW_BASE_URL ?? '').trim();
  const render = (env.RENDER_EXTERNAL_URL ?? '').trim();
  const railwayDomain = (env.RAILWAY_PUBLIC_DOMAIN ?? '').trim();
  const railway = railwayDomain === '' ? '' : /^https?:\/\//.test(railwayDomain) ? railwayDomain : `https://${railwayDomain}`;
  const own = render !== '' ? render : railway;
  if (stated !== '' && !isPlaceholderHost(stated)) return stated;
  return own !== '' ? own : stated;
}

/**
 * The service's own public https origin, when the host states one. A UCP store
 * or catalog fetches our agent profile from it, so a local address is no use.
 */
function publicOrigin(env: NodeJS.ProcessEnv): string {
  const stated = String(env.COMMERCE_MCP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (/^https:\/\/\S+$/.test(stated)) return stated;
  const render = (env.RENDER_EXTERNAL_URL ?? '').trim().replace(/\/+$/, '');
  if (/^https:\/\/\S+$/.test(render)) return render;
  const railwayDomain = (env.RAILWAY_PUBLIC_DOMAIN ?? '').trim();
  const railway = railwayDomain === '' ? '' : /^https?:\/\//.test(railwayDomain) ? railwayDomain.replace(/\/+$/, '') : `https://${railwayDomain}`;
  return /^https:\/\/\S+$/.test(railway) ? railway : '';
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  /**
   * Postgres is the deployment: a host that scales to zero keeps no file. A local
   * path is still accepted, for a development box with no database installed;
   * it runs the same SQL through PGlite.
   */
  const databaseUrl = (env.COMMERCE_DATABASE_URL ?? '').trim();
  const dbPath = (env.COMMERCE_DB ?? '').trim();
  let target: string;
  if (databaseUrl !== '') {
    if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
      throw new Error('COMMERCE_DATABASE_URL must be a postgres:// connection string');
    }
    target = databaseUrl;
  } else if (dbPath !== '') {
    if (!path.isAbsolute(dbPath)) throw new Error('COMMERCE_DB must be an absolute path');
    target = dbPath;
  } else {
    throw new Error('set COMMERCE_DATABASE_URL (postgres://…) or COMMERCE_DB (a local path)');
  }
  const userSalt = required(env, 'COMMERCE_USER_SALT', 32);
  const approvalSecret = required(env, 'COMMERCE_APPROVAL_SECRET', 40);
  // Every link appends its own path (`/approve`, `/swap`, `/signin/<token>`), so a
  // base that already names `/approve` would answer `/approve/approve`.
  const reviewBaseUrl = httpsUrl(reviewBase(env), 'PUBLIC_BASE_URL or COMMERCE_REVIEW_BASE_URL').replace(/\/approve$/, '');

  // A person may raise their own per-order shopping cap to a million naira, so
  // the day's window has to hold one: the defaults leave room for it.
  const caps: Caps = {
    perOrder: cap(env, 'COMMERCE_CAP_PER_ORDER', '50000.00'),
    daily: cap(env, 'COMMERCE_CAP_DAILY', '1000000.00'),
    weekly: cap(env, 'COMMERCE_CAP_WEEKLY', '5000000.00'),
    monthly: cap(env, 'COMMERCE_CAP_MONTHLY', '10000000.00'),
  };
  // Refused at boot rather than at the first order, so a bad pair fails in front of the operator.
  try {
    assertCaps(caps);
  } catch (error) {
    throw new Error(`spend caps are unusable: ${(error as CommerceError).message}`);
  }

  const root = path.dirname(dbPath !== '' ? dbPath : path.join(process.cwd(), 'commerce.db'));
  const auditDir = env.COMMERCE_AUDIT_DIR ?? path.join(root, 'audit');
  mkdirSync(auditDir, { recursive: true, mode: 0o700 });

  const store = new Store(target);
  // Set, and the browser runs somewhere that stays up when this box does not.
  const remote = browserFromEnv(env);
  const provider = new PlaywrightProvider({
    auditDir,
    // Sessions live beside everything else, so any instance can serve any person
    // and a restart does not log everyone out.
    store: new SqlSessionStore({ store, key: sessionKeyFromEnv(env) }),
    headless: env.COMMERCE_HEADLESS !== 'false',
    // A merchant fixture store is a test concern, never a production default.
    allowLocalhttp: env.COMMERCE_ALLOW_LOCAL_HTTP === 'true',
    // Shops that refuse an obviously automated browser get the real Chrome.
    stealth: env.COMMERCE_BROWSER_STEALTH !== 'false',
    ...(remote ? { remote } : {}),
  });

  const affiliate = jforceFromEnv(env);
  const registry = new AdapterRegistry();
  // Jumia stays out of the registry until its bot wall is solved: every browser
  // profile we have is challenged, so it is not offered, searched, quoted or
  // ordered. Set JUMIA_ENABLED=true to put it back in.
  if ((env.JUMIA_ENABLED ?? '').trim().toLowerCase() === 'true') {
    registry.register(
      new JumiaAdapter({
        provider,
        origin: env.COMMERCE_JUMIA_ORIGIN ?? 'https://www.jumia.com.ng',
        cacheTtlSeconds: Number(env.COMMERCE_SEARCH_CACHE_SECONDS ?? 900),
        quoteTtlSeconds: Number(env.COMMERCE_QUOTE_TTL_SECONDS ?? 90),
        screenshotsDir: path.join(root, 'screenshots'),
        sessionTtlSeconds: Number(env.COMMERCE_SESSION_TTL_SECONDS ?? 43_200),
        affiliate,
      }),
    );
  }
  // Konga ships nationwide, which is what a person outside Lagos needs. It is
  // handoff-only: the person pays on Konga's own checkout.
  registry.register(
    new KongaAdapter({
      provider,
      origin: env.COMMERCE_KONGA_ORIGIN ?? 'https://www.konga.com',
      cacheTtlSeconds: Number(env.COMMERCE_SEARCH_CACHE_SECONDS ?? 900),
      quoteTtlSeconds: Number(env.COMMERCE_QUOTE_TTL_SECONDS ?? 90),
    }),
  );
  // Genesis and Viva. Filmhouse is off until its bot wall is solved. A search names the branches near the person.
  // A quote asks for every text field and does not invent a ticket price.
  // Genesis's card payment runs through Crossmint when it is configured (its own
  // booking steps sit behind a bot wall); the adapter is registered below.
  let crossmintAdapter: CrossmintAdapter | null = null;
  // Genesis is handoff-only: its card is paid on Genesis's own payment page, never
  // with the vault card, so the cinema adapter takes no Crossmint checkout.
  // Genesis adds a flat booking fee at its review basket: the adapter carries it
  // in the quote so the approved total is what the basket asks for. The default
  // is what the branches stated when it was measured; an operator overrides it
  // with COMMERCE_GENESIS_BOOKING_FEE when Genesis changes it.
  const genesisBookingFee = String(env.COMMERCE_GENESIS_BOOKING_FEE ?? '').trim();
  if (genesisBookingFee !== '' && !/^\d+(\.\d{1,2})?$/.test(genesisBookingFee)) {
    throw new Error('COMMERCE_GENESIS_BOOKING_FEE must be a naira amount like 200.00');
  }
  registry.register(new CinemaAdapter({ provider, ...(genesisBookingFee === '' ? {} : { genesisBookingFee }) }));
  // Hotels, flights and the rest of travel are opencommerce. Booking.com is not used.
  // Flights stay there until a Wakanow API key arrives.
  // The page adapter is not registered: its search never returned a fare, and a
  // zero-price stub must not be offered as something Bailey can book.

  // opencommerce buys from millions of stores, flights included, through the same
  // Agentcard account the vault uses. It is registered only when that account is
  // configured, because the credential is the whole surface.
  const opencommerceId = String(env.AGENTCARD_CLIENT_ID ?? '').trim();
  const opencommerceSecret = String(env.AGENTCARD_CLIENT_SECRET ?? '').trim();
  // Agentcard's own budget for one turn is 110 seconds, after which it answers
  // `turn_continues`; the client waits past that, then reads the conversation for
  // up to a minute while the turn finishes. One quote can take several turns — a
  // pick, the store asking for the address, the cart it then builds — so the queue
  // window covers a few of them instead of cutting the quote off mid-way.
  const opencommerceTimeoutMs = Number(env.COMMERCE_OPENCOMMERCE_TIMEOUT_MS ?? 130_000);
  const opencommerceQueueTimeoutMs = Number(env.COMMERCE_OPENCOMMERCE_QUEUE_TIMEOUT_MS ?? Math.max(opencommerceTimeoutMs + 70_000, 300_000));
  let opencommerceAdapter: OpencommerceAdapter | null = null;
  if (opencommerceId !== '' && opencommerceSecret !== '') {
    opencommerceAdapter = new OpencommerceAdapter({
      client: new OpencommerceClient({
        clientId: opencommerceId,
        clientSecret: opencommerceSecret,
        ...(env.OPENCOMMERCE_BASE_URL ? { baseUrl: env.OPENCOMMERCE_BASE_URL } : {}),
        timeoutMs: opencommerceTimeoutMs,
      }),
      quoteTtlSeconds: Number(env.COMMERCE_QUOTE_TTL_SECONDS ?? 90),
    });
    registry.register(opencommerceAdapter);
  }

  const webhookSecret = env.COMMERCE_WEBHOOK_SECRET ?? '';
  const webhooks = new WebhookSender({
    store,
    // One secret in v1, named per developer in the database so a second can be added later.
    resolveSecret: async (id: string) => (id && webhookSecret.length >= 16 ? webhookSecret : null),
  });

  const stockRules = stockRulesFromEnv(env);

  // A store a person connects themselves. Off unless the deployment can name itself
  // by a public url, because the client id is that url.
  const chowdeck = chowdeckFromEnv(env, store);
  if (chowdeck !== null) {
    // Both of Chowdeck's surfaces need the customer's own connection, so the adapter
    // is only reachable once this deployment can name a client.
    registry.register(
      new ChowdeckAdapter({
        endpoint: chowdeckEnvironmentFromEnv(env).resource,
        tokens: (userRefHash: string) => chowdeck.tokens(userRefHash),
        provider,
        sessionTtlSeconds: Number(env.COMMERCE_SESSION_TTL_SECONDS ?? 43_200),
        webTimeoutMs: Number(env.COMMERCE_WEB_TIMEOUT_MS ?? 20_000),
        // The store's agent connection is the path: it is the store's own official
        // surface, and it is the only one that searches and orders as the customer.
        // CHOWDECK_MCP=false falls back to the website API for a deployment that
        // has no connection configured.
        mcp: (env.CHOWDECK_MCP ?? 'true').trim().toLowerCase() !== 'false',
      }),
    );
  }

  // The naira-per-dollar rate moves, so it is read from the market and cached for
  // a few minutes; the pinned value is only the fallback before the first read.
  const coingecko = new CoinGeckoStocks({ apiKey: env.COINGECKO_API_KEY ?? '', categories: categoriesFromEnv(env) });
  const fx: FxRate = new MarketRate({
    read: () => coingecko.usdNgn(),
    fallback: pinnedRate(env),
    ttlMs: fxTtlMs(env),
  });

  // The card vault is read once: the Crossmint adapter creates its order intents
  // through the same vault the card rail uses. The saved card id is Crossmint's
  // own payment method, stored apart from the other vaults' user ids.
  const vault = vaultFromEnv(
    env,
    fetch,
    fx,
    async (userRefHash) => (await store.crossmintCard(userRefHash))?.paymentMethodId ?? null,
    publicOrigin(env),
  );

  // The public half of the key our Crossmint user JWTs are signed with: the one
  // URL an operator registers with Crossmint as the auth provider.
  const crossmintJwtKey = String(env.CROSSMINT_JWT_PRIVATE_KEY ?? '').trim();
  const crossmintJwks = crossmintJwtKey === ''
    ? undefined
    : crossmintJwksDocument(crossmintJwtKey, String(env.CROSSMINT_JWT_KID ?? '').trim() || undefined);

  // Crossmint Agent Checkouts buys on any store's website: a product link, a task
  // and a spending cap, with the card in the Crossmint vault paying at the payment
  // step. Its vault is its own, built from the CROSSMINT_* keys, so it can run
  // beside whatever COMMERCE_CARD_VAULT pays the browser rail: an Agentcard card
  // id and a Crossmint order intent are different things and must never mix.
  // Channel3 is the discovery shelf: it finds the product and returns every
  // store offer that sells it, and an item id from it is a `crossmint:<url>` — the
  // quote and the order run through Crossmint Agent Checkouts.
  const channel3Key = String(env.CHANNEL3_API_KEY ?? '').trim();
  let channel3Adapter: Channel3Adapter | null = null;
  if (channel3Key !== '') {
    channel3Adapter = new Channel3Adapter({
      client: new Channel3Client({
        apiKey: channel3Key,
        ...(env.CHANNEL3_API_BASE ? { baseUrl: env.CHANNEL3_API_BASE } : {}),
      }),
    });
    registry.register(channel3Adapter);
  }
  const crossmintKey = String(env.CROSSMINT_SERVER_API_KEY ?? '').trim();
  const crossmintClientKey = String(env.CROSSMINT_CLIENT_API_KEY ?? '').trim();
  const crossmintProjectId = String(env.CROSSMINT_PROJECT_ID ?? '').trim();
  // A Crossmint checkout that is still preparing at the budget answers as a
  // resumable pending quote, so the wait stays under a caller's own timeout.
  const crossmintTimeoutMs = Number(env.COMMERCE_CROSSMINT_TIMEOUT_MS ?? 45_000);
  const crossmintQueueTimeoutMs = Number(
    env.COMMERCE_CROSSMINT_QUEUE_TIMEOUT_MS ?? Math.max(crossmintTimeoutMs + 70_000, 300_000),
  );
  // Shopify's Global Catalog is a second discovery shelf beside Channel3: it needs
  // no key, only our agent profile at a public https URL, and its items are
  // crossmint:<url> links so Crossmint Agent Checkouts quotes and buys them.
  const agentOrigin = publicOrigin(env);
  let shopifyAdapter: ShopifyCatalogAdapter | null = null;
  if (crossmintKey !== '' && agentOrigin !== '') {
    shopifyAdapter = new ShopifyCatalogAdapter({
      client: new ShopifyCatalogClient({
        agentProfile: `${agentOrigin}${AGENT_PROFILE_PATH}`,
        ...(env.SHOPIFY_CATALOG_URL ? { baseUrl: env.SHOPIFY_CATALOG_URL } : {}),
      }),
    });
    registry.register(shopifyAdapter);
  }
  // The checkout runs on the server key alone, so quoting works before the card
  // vault is fully wired; paying needs the client key, the project id and the
  // JWT signing key, and until they are set the vault is the disabled one.
  if (crossmintKey !== '') {
    const kid = String(env.CROSSMINT_JWT_KID ?? '').trim();
    const crossmintEncryptedKey = String(env.CROSSMINT_ENCRYPTED_CARD_PRIVATE_KEY ?? '').trim();
    const crossmintVaultReady =
      crossmintClientKey !== '' && crossmintProjectId !== '' && crossmintJwtKey !== '';
    // Channel3 and Shopify's Global Catalog run alongside each other: both find
    // products and return crossmint:<url> items, so the catalogue asks both and
    // merges what they find. opencommerce is the fallback when neither is set up.
    const catalogues: CatalogueSource[] = [
      ...(channel3Adapter !== null ? [(input: SearchInput, context: MerchantContext) => channel3Adapter!.search(input, context)] : []),
      ...(shopifyAdapter !== null ? [(input: SearchInput, context: MerchantContext) => shopifyAdapter!.search(input, context)] : []),
    ];
    const catalogue: CatalogueSource | undefined =
      catalogues.length > 0
        ? combinedCatalogue(catalogues)
        : opencommerceAdapter === null
          ? undefined
          : (input: SearchInput, context: MerchantContext) => opencommerceAdapter.search(input, context);
    crossmintAdapter = new CrossmintAdapter({
      client: new CrossmintCheckoutsClient({
        serverKey: crossmintKey,
        ...(env.CROSSMINT_API_BASE ? { baseUrl: env.CROSSMINT_API_BASE } : {}),
        timeoutMs: Number(env.COMMERCE_CROSSMINT_HTTP_TIMEOUT_MS ?? 30_000),
      }),
      ...(catalogue !== undefined ? { catalogue } : {}),
      vault: crossmintVaultReady
        ? new CrossmintVault({
            clientKey: crossmintClientKey,
            ...(agentOrigin !== '' ? { origin: agentOrigin } : {}),
            jwtFor: (userRefHash) =>
              signCrossmintJwt({ projectId: crossmintProjectId, privateKey: crossmintJwtKey, userId: userRefHash, ...(kid ? { kid } : {}) }),
            paymentMethodFor: async (userRefHash) => (await store.crossmintCard(userRefHash))?.paymentMethodId ?? null,
            ...(crossmintEncryptedKey ? { privateKey: crossmintEncryptedKey } : {}),
            ...(env.CROSSMINT_API_BASE ? { baseUrl: env.CROSSMINT_API_BASE } : {}),
            consentSecret: approvalSecret,
            spentConsents: {
              load: () => store.spentConsents(),
              save: (nonce, until, intentId) => store.rememberSpentConsent(nonce, until, intentId),
              claim: (nonce, until, intentId) => store.claimSpentConsent(nonce, until, intentId),
            },
            fetchImpl: fetch,
          })
        : new DisabledVault(),
      quoteTtlSeconds: Number(env.COMMERCE_QUOTE_TTL_SECONDS ?? 90),
      waitMs: crossmintTimeoutMs,
      maxCost: {
        ...(env.COMMERCE_CROSSMINT_MAX_COST_USD ? { USD: env.COMMERCE_CROSSMINT_MAX_COST_USD } : {}),
        ...(env.COMMERCE_CROSSMINT_MAX_COST_NGN ? { NGN: env.COMMERCE_CROSSMINT_MAX_COST_NGN } : {}),
      },
    });
    registry.register(crossmintAdapter);
  }

  return {
    store,
    provider,
    registry,
    queue: new MerchantQueue({
      // A Crossmint quote is a long HTTP wait (up to two minutes), so the ceiling
      // leaves room for other merchants' work while one or two are running.
      concurrency: Number(env.COMMERCE_QUEUE_CONCURRENCY ?? 4),
      timeoutMs: Number(env.COMMERCE_QUEUE_TIMEOUT_MS ?? 60_000),
      timeouts: { opencommerce: opencommerceQueueTimeoutMs, crossmint: crossmintQueueTimeoutMs },
    }),
    webhooks,
    userSalt,
    approvalSecret,
    reviewBaseUrl,
    caps,
    host: env.COMMERCE_HOST ?? '127.0.0.1',
    // A managed host assigns the port; COMMERCE_PORT still wins when set.
    port: Number(env.COMMERCE_PORT ?? env.PORT ?? 8787),
    affiliate,
    fx,
    vault,
    ...(crossmintJwks ? { crossmintJwks } : {}),
    vaultSessions: vaultSessionsFromEnv(env),
    vaultPresets: vaultPresetsFromEnv(env),
    vaultCheckouts: vaultCheckoutsFromEnv(env),
    vaultWebhook: env.AGENTCARD_WEBHOOK_SECRET
      ? { secret: env.AGENTCARD_WEBHOOK_SECRET, clientId: env.AGENTCARD_CLIENT_ID ?? null }
      : null,
    payments: purchasesFromEnv(env),
    payout: payoutFromEnv(env),
    mcpHttp: mcpHttpFromEnv(env),
    chowdeck,
    signup: signupFromEnv(env, stockRules.network),
    stocks: {
      // Read once at boot: a bad cap fails in front of the operator, not at a buy.
      rules: stockRules,
      catalogue: new StockCatalogue(),
      dex: dexFromEnv(env),
      chain: new BaseChain(stockRules.network),
      signer: privySignerFromEnv(env),
      solana: {
        stocks: coingecko,
        jupiter: new Jupiter({ apiKey: env.JUPITER_API_KEY ?? '' }),
        cluster: new SolanaCluster({ url: env.SOLANA_RPC_URL }),
        signer: solanaSignerFromEnv(env),
        gate: gateFromEnv(env),
      },
      // Base only until the operator asks for Solana back.
      solanaEnabled: flag(env, 'COMMERCE_SOLANA_ENABLED'),
    },
  };
}
