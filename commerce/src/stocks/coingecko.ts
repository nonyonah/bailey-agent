/**
 * Tokenized stocks as CoinGecko knows them: which tokenized equities exist on
 * Solana, where each one's mint is, and how deep the pools under it are.
 *
 * The catalogue is a CoinGecko category, not a list we ship, so an issuer that
 * lists a new company appears in Bailey without a deployment — that is the long
 * tail this is here for. The mint is read from CoinGecko's own platform map and
 * never from the caller, because the address is the only thing that decides what
 * actually gets bought.
 *
 * Two API families sit behind one class: public market data, where a key is
 * optional and a keyless call is rate-limited by IP, and onchain data, where a
 * key is required and liquidity, decimals and the traded price come from.
 */
import { CommerceError } from '../core/errors.ts';

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const DEMO_BASE = 'https://api.coingecko.com/api/v3';
const CATALOGUE_CACHE_MS = 10 * 60 * 1000;
const PLATFORMS_CACHE_MS = 24 * 60 * 60 * 1000;
const LIQUIDITY_CACHE_MS = 60 * 1000;
const MAX_PAGES = 4;
const PER_PAGE = 250;

/** The issuer whose tokens carry the deepest Solana liquidity today. */
export const DEFAULT_CATEGORIES: readonly string[] = ['xstocks-ecosystem'];

export interface SolanaStock {
  /** CoinGecko's id, which is how every other CoinGecko call names the asset. */
  readonly id: string;
  /** Upper case for comparisons; the mint keeps the issuer's own casing. */
  readonly symbol: string;
  readonly name: string;
  readonly mint: string;
  readonly issuer: string;
  readonly iconUrl: string | null;
  readonly priceUsd: number | null;
  readonly marketCapUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly athUsd: number | null;
  readonly athChangePct: number | null;
}

export interface SolanaLiquidity {
  readonly mint: string;
  readonly symbol: string | null;
  /** The price the pools are trading at, which is the only price a fill can meet. */
  readonly priceUsd: number | null;
  /** Everything the mint's pools hold together, in USD. */
  readonly reserveUsd: number;
  readonly volume24hUsd: number;
  readonly decimals: number;
  readonly poolCount: number;
  readonly topPool: { readonly address: string; readonly name: string; readonly reserveUsd: number } | null;
}

interface MarketRow {
  id?: string;
  symbol?: string;
  name?: string;
  image?: string | null;
  current_price?: number | null;
  market_cap?: number | null;
  total_volume?: number | null;
  ath?: number | null;
  ath_change_percentage?: number | null;
}

interface PlatformRow {
  id?: string;
  platforms?: Record<string, string>;
}

type Mode = 'pro' | 'demo' | 'keyless';

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isMint(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

export class CoinGeckoStocks {
  readonly #key: string;
  readonly #categories: readonly string[];
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #mode: Mode | null = null;
  #catalogue: { at: number; value: readonly SolanaStock[] } | null = null;
  #platforms: { at: number; value: ReadonlyMap<string, string> } | null = null;
  readonly #liquidity = new Map<string, { at: number; value: SolanaLiquidity }>();

  constructor(options: { apiKey?: string | null; categories?: readonly string[]; fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.#key = String(options.apiKey ?? '').trim();
    this.#categories = options.categories && options.categories.length > 0 ? options.categories : DEFAULT_CATEGORIES;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  /** Every tokenized stock this deployment can buy on Solana, priced. */
  async stocks(): Promise<readonly SolanaStock[]> {
    if (this.#catalogue && this.#now() - this.#catalogue.at < CATALOGUE_CACHE_MS) return this.#catalogue.value;
    const seen = new Map<string, SolanaStock>();
    for (const category of this.#categories) {
      for (const row of await this.#markets(category)) {
        if (typeof row.id !== 'string' || row.id === '') continue;
        if (typeof row.symbol !== 'string' || row.symbol.trim() === '') continue;
        const mint = (await this.#platformsMap()).get(row.id);
        if (!mint) continue;
        const stock: SolanaStock = {
          id: row.id,
          symbol: row.symbol.trim().toUpperCase(),
          name: typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : row.symbol.trim().toUpperCase(),
          mint,
          issuer: category,
          iconUrl: typeof row.image === 'string' ? row.image : null,
          priceUsd: finite(row.current_price),
          marketCapUsd: finite(row.market_cap),
          volume24hUsd: finite(row.total_volume),
          athUsd: finite(row.ath),
          athChangePct: finite(row.ath_change_percentage),
        };
        // One issuer wins per mint; the categories are ordered, so the first one stays.
        if (!seen.has(mint)) seen.set(mint, stock);
      }
    }
    if (seen.size === 0) throw new CommerceError('store_unavailable', 'the tokenized-stock catalogue came back empty');
    const value = [...seen.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
    this.#catalogue = { at: this.#now(), value };
    return value;
  }

  /**
   * The market's naira price for a dollar, as CoinGecko's USDC/NGN pair states it.
   *
   * USDC trades at a dollar, so its naira price is the rate a conversion happens
   * at. This is the one rate the cap check, the card limit and the two-shelf
   * search all read, so a stale constant never decides what a person can spend.
   */
  async usdNgn(): Promise<number> {
    const body = await this.#get<Record<string, { ngn?: number }>>('/simple/price', {
      ids: 'usd-coin',
      vs_currencies: 'ngn',
    });
    const rate = finite(body['usd-coin']?.ngn);
    if (rate === null || rate <= 0) {
      throw new CommerceError('store_unavailable', 'CoinGecko returned no naira price for the dollar');
    }
    return rate;
  }

  /**
   * One stock, by ticker, CoinGecko id or mint. An ambiguous ticker resolves to
   * nothing rather than to a guess: two issuers can list the same company.
   */
  async find(query: string): Promise<SolanaStock> {
    const raw = String(query ?? '').trim();
    if (raw === '') throw new CommerceError('invalid_input', 'a stock ticker is required, such as TSLAx');
    const stocks = await this.stocks();
    if (isMint(raw)) {
      const byMint = stocks.find((stock) => stock.mint === raw);
      if (byMint) return byMint;
    }
    const wanted = raw.toUpperCase();
    const exact = stocks.filter((stock) => stock.symbol === wanted);
    if (exact.length === 1) return exact[0] as SolanaStock;
    if (exact.length > 1) {
      throw new CommerceError('invalid_input', `${wanted} is listed by more than one issuer; name the mint address instead`);
    }
    const byId = stocks.find((stock) => stock.id.toLowerCase() === raw.toLowerCase());
    if (byId) return byId;
    // A person types TSLA; the token is TSLAx. Only an unambiguous suffix resolves.
    const alias = stocks.filter((stock) => stock.symbol.startsWith(wanted) && stock.symbol.length - wanted.length <= 2);
    if (alias.length === 1) return alias[0] as SolanaStock;
    if (alias.length > 1) {
      throw new CommerceError('invalid_input', `${wanted} matches ${alias.map((stock) => stock.symbol).join(', ')}; name one of them`);
    }
    const sample = stocks.slice(0, 12).map((stock) => stock.symbol).join(', ');
    throw new CommerceError('not_found', `${wanted} is not a tokenized stock on Solana; a few that are: ${sample}`);
  }

  /**
   * The pools under one mint. This is the gate a buy has to pass: a price from a
   * venue and the depth that price is good for, both from CoinGecko rather than
   * from the router that profits from the fill.
   */
  async liquidity(mint: string): Promise<SolanaLiquidity> {
    if (!isMint(mint)) throw new CommerceError('invalid_input', 'a Solana mint address is required');
    const cached = this.#liquidity.get(mint);
    if (cached && this.#now() - cached.at < LIQUIDITY_CACHE_MS) return cached.value;
    const token = await this.#get<{ data?: { attributes?: Record<string, unknown> } }>(
      `/onchain/networks/solana/tokens/${mint}`,
      {},
      true,
    );
    const attributes = token.data?.attributes ?? {};
    const volume = attributes.volume_usd as Record<string, unknown> | undefined;
    let pools: Array<{ address: string; name: string; reserveUsd: number }> = [];
    try {
      const list = await this.#get<{ data?: Array<{ attributes?: Record<string, unknown> }> }>(
        `/onchain/networks/solana/tokens/${mint}/pools`,
        { page: '1' },
        true,
      );
      pools = (list.data ?? [])
        .map((row) => {
          const pool = row.attributes ?? {};
          return {
            address: String(pool.address ?? ''),
            name: String(pool.name ?? ''),
            reserveUsd: finite(pool.reserve_in_usd) ?? 0,
          };
        })
        .filter((pool) => pool.address !== '')
        .sort((a, b) => b.reserveUsd - a.reserveUsd);
    } catch {
      // The token's own reserve is the number the gate uses; the pool list only adds detail.
      pools = [];
    }
    const decimals = attributes.decimals;
    if (!Number.isInteger(decimals) || (decimals as number) < 0 || (decimals as number) > 18) {
      throw new CommerceError('store_unavailable', 'CoinGecko did not return the mint its decimals, so no amount could be computed');
    }
    const value: SolanaLiquidity = {
      mint,
      symbol: typeof attributes.symbol === 'string' ? attributes.symbol : null,
      priceUsd: finite(Number(attributes.price_usd)),
      reserveUsd: finite(Number(attributes.total_reserve_in_usd)) ?? 0,
      volume24hUsd: finite(volume?.h24 !== undefined ? Number(volume.h24) : null) ?? 0,
      decimals: decimals as number,
      poolCount: pools.length,
      topPool: pools[0] ?? null,
    };
    this.#liquidity.set(mint, { at: this.#now(), value });
    return value;
  }

  async #markets(category: string): Promise<readonly MarketRow[]> {
    const rows: MarketRow[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await this.#get<MarketRow[]>('/coins/markets', {
        vs_currency: 'usd',
        category,
        order: 'market_cap_desc',
        per_page: String(PER_PAGE),
        page: String(page),
        sparkline: 'false',
      });
      if (!Array.isArray(body) || body.length === 0) break;
      rows.push(...body);
      if (body.length < PER_PAGE) break;
    }
    return rows;
  }

  /** CoinGecko's id → Solana mint, for every coin it lists on Solana. */
  async #platformsMap(): Promise<ReadonlyMap<string, string>> {
    if (this.#platforms && this.#now() - this.#platforms.at < PLATFORMS_CACHE_MS) return this.#platforms.value;
    const rows = await this.#get<PlatformRow[]>('/coins/list', { include_platform: 'true' });
    const value = new Map<string, string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row.id !== 'string') continue;
      const mint = row.platforms?.solana;
      if (isMint(mint)) value.set(row.id, mint);
    }
    if (value.size === 0) throw new CommerceError('store_unavailable', 'CoinGecko returned no Solana mints for its coins');
    this.#platforms = { at: this.#now(), value };
    return value;
  }

  /**
   * A pro key and a demo key each only answer on their own host, so the pair is
   * worked out once from a ping rather than guessed from the key's shape. A ping
   * that could not be answered — a timeout, a 5xx, a rate limit — decides
   * nothing: the mode stays open so the next call asks again instead of locking
   * the deployment onto the wrong host forever.
   */
  async #base(): Promise<string> {
    if (this.#mode === null) {
      if (this.#key === '') {
        this.#mode = 'keyless';
      } else {
        try {
          const response = await this.#fetch(`${PRO_BASE}/ping`, {
            headers: { accept: 'application/json', 'x-cg-pro-api-key': this.#key },
            signal: AbortSignal.timeout(10_000),
          });
          if (response.ok) {
            this.#mode = 'pro';
            return PRO_BASE;
          }
          const body = (await response.json().catch(() => ({}))) as { error_code?: number };
          if (body.error_code === 10011) this.#mode = 'demo';
          else if (body.error_code === 10010) this.#mode = 'pro';
          else return DEMO_BASE;
        } catch {
          return DEMO_BASE;
        }
      }
    }
    return this.#mode === 'pro' ? PRO_BASE : DEMO_BASE;
  }

  async #get<T>(path: string, params: Record<string, string>, needsKey = false): Promise<T> {
    if (needsKey && this.#key === '') {
      throw new CommerceError(
        'rail_unavailable',
        'CoinGecko onchain data needs an API key, so liquidity could not be checked',
      );
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const base = await this.#base();
      const url = new URL(`${base}${path}`);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'Bailey-commerce/0.1' };
      if (this.#key !== '') {
        headers[this.#mode === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.#key;
      }
      let response: Response;
      try {
        response = await this.#fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      } catch {
        throw new CommerceError('store_unavailable', 'CoinGecko is unreachable');
      }
      if (response.status === 429) {
        throw new CommerceError('rate_limited', 'CoinGecko rate-limited this deployment; nothing was bought', { status: 429 });
      }
      if (!response.ok) {
        // A key on the wrong host answers with CoinGecko's own code: 10010 is a pro
        // key on the public host, 10011 a demo key on the pro host. Switch once
        // and ask again rather than failing every read from then on.
        const body = (await response.json().catch(() => ({}))) as { error_code?: number };
        if (this.#key !== '' && body.error_code === 10010 && this.#mode !== 'pro') {
          this.#mode = 'pro';
          continue;
        }
        if (this.#key !== '' && body.error_code === 10011 && this.#mode !== 'demo') {
          this.#mode = 'demo';
          continue;
        }
        throw new CommerceError('store_unavailable', `CoinGecko answered HTTP ${response.status} for ${path}`);
      }
      if (this.#mode === null) this.#mode = base === PRO_BASE ? 'pro' : 'demo';
      try {
        return (await response.json()) as T;
      } catch {
        throw new CommerceError('store_unavailable', 'CoinGecko returned invalid JSON');
      }
    }
    throw new CommerceError('store_unavailable', `CoinGecko refused the API key for ${path}`);
  }
}

/**
 * Category ids a deployment may ask for. Kept here so a bad value fails at boot
 * instead of quietly emptying a catalogue at the first buy.
 */
export function categoriesFromEnv(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = String(env.COINGECKO_STOCK_CATEGORIES ?? '').trim();
  if (raw === '') return DEFAULT_CATEGORIES;
  const categories = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  for (const category of categories) {
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(category)) throw new Error(`COINGECKO_STOCK_CATEGORIES has an invalid id: ${category}`);
  }
  return [...new Set(categories)];
}

/** A chat-sized line per stock: ticker, company and what it costs now. */
export function describeSolanaStocks(stocks: readonly SolanaStock[], limit = 25): string {
  return stocks
    .slice(0, limit)
    .map((stock) => {
      const price = stock.priceUsd === null ? 'no price' : `$${stock.priceUsd.toFixed(2)}`;
      return `${stock.symbol} — ${stock.name} (${price})`;
    })
    .join('\n');
}
