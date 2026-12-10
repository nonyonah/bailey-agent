/**
 * Coinbase's tokenized-stock catalogue: which companies exist onchain, at what
 * address and precision. Read-only and keyless, cached for ten minutes because
 * the list changes when a listing does, not between two chat messages.
 *
 * The upstream list is paged a hundred tokens at a time, so a cache that reads
 * only the first page silently hides the rest of the market from a person.
 */
import { CommerceError } from '../core/errors.ts';

const CATALOGUE = 'https://api.coinbase.com/v1/tokenized-stocks';
const CHAINS = 'https://api.coinbase.com/v1/tokenized-stocks/chains';
const CACHE_MS = 10 * 60 * 1000;
const MAX_PAGES = 20;

export const BASE_CHAIN_ID = 8453;

export interface StockToken {
  /** The onchain symbol, which carries a `c` suffix: AAPLc, not AAPL. */
  readonly symbol: string;
  readonly name: string;
  readonly address: string;
  readonly decimals: number;
  readonly iconUrl: string | null;
}

/** The Base contracts Coinbase publishes alongside the tokens. */
export interface StockChain {
  readonly chainId: number;
  readonly chain: string;
  readonly policyRegistry: string | null;
  readonly tokenSupplyManager: string | null;
  readonly tokenFactory: string | null;
}

interface TokenRow {
  contract_address?: string;
  symbol?: string;
  name?: string;
  decimals?: number;
  icon_url?: string;
}

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function toToken(row: TokenRow): StockToken | null {
  if (!isAddress(row.contract_address)) return null;
  if (typeof row.symbol !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(row.symbol)) return null;
  if (typeof row.name !== 'string' || row.name.trim() === '') return null;
  if (!Number.isInteger(row.decimals) || (row.decimals as number) < 0 || (row.decimals as number) > 18) return null;
  return {
    symbol: row.symbol,
    name: row.name.trim(),
    address: row.contract_address,
    decimals: row.decimals as number,
    iconUrl: typeof row.icon_url === 'string' ? row.icon_url : null,
  };
}

export class StockCatalogue {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #tokens: { at: number; value: readonly StockToken[] } | null = null;
  #chains: { at: number; value: readonly StockChain[] } | null = null;

  constructor(options: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  /** Every tokenized stock, paged through and de-duplicated by address. */
  async tokens(): Promise<readonly StockToken[]> {
    if (this.#tokens && this.#now() - this.#tokens.at < CACHE_MS) return this.#tokens.value;
    const seen = new Map<string, StockToken>();
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL(CATALOGUE);
      if (pageToken) url.searchParams.set('page_token', pageToken);
      const body = await this.#get<{ tokens?: TokenRow[]; next_page_token?: string | null }>(url);
      for (const row of body.tokens ?? []) {
        const token = toToken(row);
        if (token) seen.set(token.address.toLowerCase(), token);
      }
      pageToken = typeof body.next_page_token === 'string' && body.next_page_token !== '' ? body.next_page_token : null;
      if (!pageToken) break;
    }
    if (seen.size === 0) throw new CommerceError('store_unavailable', 'the tokenized-stock catalogue came back empty');
    const value = [...seen.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
    this.#tokens = { at: this.#now(), value };
    return value;
  }

  /** Base's own registry addresses, so a caller can verify a token itself. */
  async chain(): Promise<StockChain | null> {
    if (this.#chains && this.#now() - this.#chains.at < CACHE_MS) {
      return this.#chains.value.find((entry) => entry.chainId === BASE_CHAIN_ID) ?? null;
    }
    const body = await this.#get<{ chains?: Array<Record<string, unknown>> }>(new URL(CHAINS));
    const value = (body.chains ?? []).map((row) => ({
      chainId: Number(row.chain_id),
      chain: String(row.chain ?? ''),
      policyRegistry: isAddress(row.policy_registry_address) ? row.policy_registry_address : null,
      tokenSupplyManager: isAddress(row.token_supply_manager_address) ? row.token_supply_manager_address : null,
      tokenFactory: isAddress(row.token_factory_address) ? row.token_factory_address : null,
    })).filter((entry) => Number.isInteger(entry.chainId));
    this.#chains = { at: this.#now(), value };
    return value.find((entry) => entry.chainId === BASE_CHAIN_ID) ?? null;
  }

  /**
   * Find one stock by its onchain symbol or the plain ticker a person types.
   * "AAPL" resolves to AAPLc; an ambiguous ticker resolves to nothing rather
   * than to a guess.
   */
  async find(symbol: string): Promise<StockToken> {
    const raw = String(symbol ?? '').trim();
    if (!/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(raw)) {
      throw new CommerceError('invalid_input', 'a stock symbol is required, such as AAPLc');
    }
    const tokens = await this.tokens();
    const wanted = raw.toUpperCase();
    const exact = tokens.filter((token) => token.symbol.toUpperCase() === wanted);
    if (exact.length === 1) return exact[0] as StockToken;
    if (exact.length > 1) throw new CommerceError('invalid_input', `${wanted} matches more than one token; name the contract address`);
    // A person types AAPL; the token is AAPLc. Only an unambiguous suffix match resolves.
    const alias = tokens.filter((token) => token.symbol.toUpperCase() === `${wanted}C`);
    if (alias.length === 1) return alias[0] as StockToken;
    throw new CommerceError('not_found', `${wanted} is not a tokenized stock on Base`);
  }

  async #get<T>(url: URL): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'Bailey-commerce/0.1' },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new CommerceError('store_unavailable', 'the tokenized-stock catalogue is unreachable');
    }
    if (!response.ok) {
      throw new CommerceError('store_unavailable', `the tokenized-stock catalogue answered HTTP ${response.status}`);
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new CommerceError('store_unavailable', 'the tokenized-stock catalogue returned invalid JSON');
    }
  }
}

/** A short, chat-sized line per stock: the symbol, the name and its ticker. */
export function describeStocks(tokens: readonly StockToken[], limit = 25): string {
  return tokens
    .slice(0, limit)
    .map((token) => `${token.symbol} — ${token.name}`)
    .join('\n');
}
