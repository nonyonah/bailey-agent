/**
 * Shopify's Global Catalog: a second discovery shelf beside Channel3.
 *
 * The Global Catalog is a UCP MCP server at `https://catalog.shopify.com/api/ucp/mcp`
 * that searches products across every Shopify merchant. It needs no API key: the
 * agent's own profile URI travels in `meta["ucp-agent"].profile`, and Shopify
 * fetches it to negotiate capabilities. Results are mapped to `crossmint:<url>`
 * items so Crossmint Agent Checkouts quotes and buys them like any other link.
 */
import { CommerceError } from '../../core/errors.ts';

const DEFAULT_BASE = 'https://catalog.shopify.com/api/ucp/mcp';
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ShopifyMoney {
  readonly amount?: unknown;
  readonly currency?: unknown;
}

export interface ShopifyVariant {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly price?: ShopifyMoney;
  readonly list_price?: ShopifyMoney;
  readonly url?: unknown;
  readonly checkout_url?: unknown;
  readonly availability?: { readonly available?: unknown };
  readonly options?: ReadonlyArray<{ readonly name?: unknown; readonly label?: unknown }>;
  readonly seller?: { readonly name?: unknown; readonly domain?: unknown };
}

export interface ShopifyProduct {
  readonly id?: unknown;
  readonly handle?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly price_range?: { readonly min?: ShopifyMoney; readonly max?: ShopifyMoney };
  readonly media?: ReadonlyArray<{ readonly type?: unknown; readonly url?: unknown }>;
  readonly options?: ReadonlyArray<{ readonly name?: unknown; readonly values?: ReadonlyArray<{ readonly label?: unknown }> }>;
  readonly variants?: readonly ShopifyVariant[];
}

export interface ShopifyCatalogSearchInput {
  readonly query: string;
  readonly limit: number;
  /** ISO 3166-1 alpha-2 country code, so offers ship where the person is. */
  readonly country?: string;
  /** ISO 4217 currency code, so prices come in the money they spend. */
  readonly currency?: string;
  readonly language?: string;
}

export interface ShopifyCatalogClientOptions {
  /** The agent's own UCP profile URI, sent so Shopify knows who is asking. */
  readonly agentProfile: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** Parse a JSON-RPC answer that may arrive as plain JSON or as a server-sent event. */
function readRpc(raw: string, contentType: string): JsonRpcResponse {
  if (contentType.includes('text/event-stream')) {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '' || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed.result !== undefined || parsed.error !== undefined) return parsed;
      } catch {
        continue;
      }
    }
    throw new CommerceError('store_unavailable', 'the Shopify catalog sent an event stream with no answer in it');
  }
  try {
    return JSON.parse(raw) as JsonRpcResponse;
  } catch {
    throw new CommerceError('store_unavailable', 'the Shopify catalog sent an answer that is not JSON');
  }
}

function parseContent(content: unknown): unknown {
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    const text = (part as { text?: unknown } | null)?.text;
    if (typeof text !== 'string' || text.trim() === '') continue;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      continue;
    }
  }
  return null;
}

export class ShopifyCatalogClient {
  readonly #agentProfile: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  #nextId = 1;

  constructor(options: ShopifyCatalogClientOptions) {
    const profile = String(options.agentProfile ?? '').trim();
    if (!/^https:\/\/\S+$/.test(profile)) {
      throw new CommerceError('invalid_input', 'the agent profile must be an https URI');
    }
    this.#agentProfile = profile;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(input: ShopifyCatalogSearchInput): Promise<readonly ShopifyProduct[]> {
    const query = String(input.query ?? '').trim();
    if (query === '') throw new CommerceError('invalid_input', 'a search needs a query');
    const limit = Math.min(Math.max(Math.trunc(input.limit || 10), 1), 50);
    const context: Record<string, unknown> = {
      ...(input.country ? { address_country: input.country } : {}),
      ...(input.currency ? { currency: input.currency } : {}),
      ...(input.language ? { language: input.language } : {}),
    };
    const catalog: Record<string, unknown> = {
      query,
      ...(Object.keys(context).length > 0 ? { context } : {}),
      filters: {
        available: true,
        ...(input.country ? { ships_to: { country: input.country } } : {}),
      },
      pagination: { limit },
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(this.#baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.#nextId++,
          method: 'tools/call',
          params: {
            name: 'search_catalog',
            arguments: { meta: { 'ucp-agent': { profile: this.#agentProfile } }, catalog },
          },
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new CommerceError('store_unavailable', 'the Shopify catalog did not answer in time');
      }
      throw new CommerceError('store_unavailable', 'the Shopify catalog could not be reached');
    } finally {
      clearTimeout(timer);
    }
    const raw = await response.text().catch(() => '');
    if (!response.ok) {
      throw new CommerceError(
        response.status === 429 ? 'rate_limited' : 'store_unavailable',
        `the Shopify catalog answered ${response.status}`,
      );
    }
    const parsed = readRpc(raw, response.headers.get('content-type') ?? '');
    if (parsed.error) {
      throw new CommerceError('store_unavailable', parsed.error.message ?? 'the Shopify catalog refused the search');
    }
    const result = parsed.result as
      | { isError?: boolean; structuredContent?: unknown; content?: unknown }
      | undefined;
    if (!result) throw new CommerceError('store_unavailable', 'the Shopify catalog returned nothing');
    if (result.isError) {
      const message = Array.isArray(result.content)
        ? String((result.content.find((part) => typeof (part as { text?: unknown })?.text === 'string') as { text?: string } | undefined)?.text ?? '')
        : '';
      throw new CommerceError('store_unavailable', message.trim() || 'the Shopify catalog search failed');
    }
    const payload = result.structuredContent ?? parseContent(result.content);
    const products = (payload as { products?: unknown } | null)?.products;
    if (!Array.isArray(products)) {
      throw new CommerceError('store_unavailable', 'the Shopify catalog sent an answer that is not a product list');
    }
    return products as readonly ShopifyProduct[];
  }
}
