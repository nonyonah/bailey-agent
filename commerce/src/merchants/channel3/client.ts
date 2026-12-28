/**
 * Channel3: the discovery shelf.
 *
 * Channel3 is a product index across retailers. One `POST /v1/search` answers
 * products with their images and the store offers that sell them; it does not
 * place orders. The offer url it returns is what Crossmint Agent Checkouts
 * quotes and buys, so a Channel3 result is a Crossmint item id.
 */
import { CommerceError } from '../../core/errors.ts';

const DEFAULT_BASE = 'https://api.trychannel3.com';
const SEARCH_PATH = '/v1/search';
const DEFAULT_TIMEOUT_MS = 20_000;

export interface Channel3Offer {
  readonly url?: unknown;
  readonly domain?: unknown;
  readonly price?: {
    readonly price?: unknown;
    readonly currency?: unknown;
    readonly compare_at_price?: unknown;
  };
  readonly availability?: unknown;
}

export interface Channel3VariantValue {
  readonly label?: unknown;
  readonly available?: unknown;
  readonly product_id?: unknown;
  readonly thumbnail_url?: unknown;
}

export interface Channel3VariantOption {
  readonly name?: unknown;
  readonly values?: readonly Channel3VariantValue[];
}

export interface Channel3Product {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly images?: unknown;
  readonly offers?: readonly Channel3Offer[];
  readonly variants?: {
    readonly options?: readonly Channel3VariantOption[];
  };
}

export interface Channel3SearchInput {
  readonly query: string;
  readonly limit: number;
  /** A stable id for the person, so Channel3 attributes the buy link to them. */
  readonly userId?: string;
  /** Groups the searches of one shopper conversation. */
  readonly conversationId?: string;
  /** ISO 3166-1 alpha-2 country code, so offers match where the person is. */
  readonly country?: string;
  /** ISO 4217 currency code, so prices come in the money they spend. */
  readonly currency?: string;
}

/**
 * The markets Channel3 prices for (its CountryCode list). Nigeria is not one of
 * them, so a person there is searched as the US in dollars and the API converts
 * the dollar price into naira itself.
 */
export const CHANNEL3_COUNTRIES: ReadonlySet<string> = new Set([
  'US', 'GB', 'EU', 'AU', 'CA', 'IE', 'DE', 'AT', 'FR', 'BE', 'IT', 'ES', 'NL', 'SE', 'FI', 'PT', 'CZ', 'GR', 'RO', 'CH', 'PL',
]);

/**
 * Channel3's config for a person's country: a market it supports, always in
 * dollars — the only currency it prices in that Bailey can quote.
 */
export function channel3Market(country?: string): { readonly country: string; readonly currency: string } {
  const code = String(country ?? '').trim().toUpperCase();
  return { country: CHANNEL3_COUNTRIES.has(code) ? code : 'US', currency: 'USD' };
}

export interface Channel3ClientOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class Channel3Client {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: Channel3ClientOptions) {
    const key = String(options.apiKey ?? '').trim();
    if (key === '') throw new CommerceError('rail_unavailable', 'a Channel3 API key is required');
    this.#apiKey = key;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(input: Channel3SearchInput): Promise<readonly Channel3Product[]> {
    const query = String(input.query ?? '').trim();
    if (query === '') throw new CommerceError('invalid_input', 'a search needs a query');
    const limit = Math.min(Math.max(Math.trunc(input.limit || 10), 1), 30);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${SEARCH_PATH}`, {
        method: 'POST',
        headers: {
          'x-api-key': this.#apiKey,
          'content-type': 'application/json',
          accept: 'application/json',
          ...(input.userId ? { 'x-user-id': input.userId.slice(0, 128) } : {}),
          ...(input.conversationId ? { 'x-conversation-id': input.conversationId.slice(0, 64) } : {}),
        },
        body: JSON.stringify({
          query,
          limit,
          ...(input.country || input.currency
            ? {
                config: {
                  ...(input.country ? { country: input.country } : {}),
                  ...(input.currency ? { currency: input.currency } : {}),
                },
              }
            : {}),
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new CommerceError('store_unavailable', 'Channel3 did not answer in time');
      }
      throw new CommerceError('store_unavailable', 'Channel3 could not be reached');
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const detail = parsed as { message?: unknown; detail?: unknown } | null;
      const message =
        typeof detail?.message === 'string' && detail.message.trim() !== ''
          ? detail.message.trim()
          : `Channel3 answered ${response.status}`;
      throw new CommerceError(response.status === 401 || response.status === 403 ? 'unauthorized' : response.status === 429 ? 'rate_limited' : 'store_unavailable', message, {
        provider: 'channel3',
        status: response.status,
      });
    }
    const products = (parsed as { products?: unknown } | null)?.products;
    if (!Array.isArray(products)) {
      throw new CommerceError('store_unavailable', 'Channel3 sent an answer that is not a product list');
    }
    return products as readonly Channel3Product[];
  }
}
