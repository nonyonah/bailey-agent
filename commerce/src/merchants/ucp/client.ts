/**
 * Merchants that speak the Universal Commerce Protocol.
 *
 * A UCP storefront publishes its capabilities at `/.well-known/ucp` and answers
 * the commerce verbs over MCP: search, product, cart, checkout, order. Speaking
 * the protocol is cheaper than driving a checkout page and far more reliable,
 * so a store that supports it is reached without a browser at all.
 *
 * Nothing here trusts a merchant beyond its own advertisement: the profile is
 * fetched, its version is checked, and every call carries the agent's profile so
 * the store can tell who is asking.
 */
import { CommerceError } from '../../core/errors.ts';

/** The version this client was written against; a store may advertise several. */
export const UCP_VERSION = '2026-08-25';

export interface UcpProfile {
  /** The version this storefront answers with. */
  readonly version: string;
  /** Every version the store advertises, newest first as it lists them. */
  readonly versions: readonly string[];
  /** Where the MCP endpoint lives, absolute and already resolved against the store. */
  readonly endpoint: string;
  /** Service names such as `dev.ucp.shopping`, for the record rather than for branching. */
  readonly services: readonly string[];
  /** Capability names such as `dev.ucp.shopping.checkout`. */
  readonly capabilities: readonly string[];
}

export interface UcpTool {
  readonly name: string;
  readonly description: string;
}

/** Prices arrive as integers in the currency's minor units. */
export interface UcpMoney {
  readonly amount: number;
  readonly currency: string;
}

export interface UcpMoneyTotal {
  readonly amount: number;
  readonly currency: string;
}

/** A store's own words about what it still needs, or what it decided. */
export interface UcpMessage {
  readonly type?: string;
  readonly code?: string;
  readonly content?: string;
  readonly severity?: string;
  readonly path?: string;
}

export interface UcpCheckout {
  readonly id?: string;
  readonly status?: string;
  readonly currency?: string;
  /** Subtotal, delivery, tax and total, by the store's own labels. */
  readonly totals?: Readonly<Record<string, UcpMoneyTotal>>;
  readonly messages?: readonly UcpMessage[];
  readonly payment?: { readonly instruments?: readonly unknown[] };
  readonly continue_url?: string;
}

export interface UcpClientOptions {
  readonly profile: UcpProfile;
  /** The agent's own profile URI, sent on every call so the store knows who asked. */
  readonly agentProfile: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

const PROFILE_KEYS = ['ucp', 'profile', 'version', 'services', 'capabilities', 'supported_versions'] as const;

function absolute(origin: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value, origin);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Read a store's UCP profile. Returns null when the store does not publish one,
 * which is not an error: most stores do not, and those go through the browser.
 */
export async function discoverUcp(
  origin: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<UcpProfile | null> {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new CommerceError('invalid_input', `${origin} is not a store address`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new CommerceError('invalid_input', 'a store address must be http or https');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  let response: Response;
  try {
    response = await fetchImpl(new URL('/.well-known/ucp', base).toString(), {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new CommerceError('store_unavailable', `the store answered ${response.status} for its UCP profile`);
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) throw new CommerceError('store_unavailable', 'the store sent a UCP profile that is not JSON');
  const ucp = (body.ucp ?? body.profile ?? body) as Record<string, unknown>;
  if (!ucp || typeof ucp !== 'object' || !PROFILE_KEYS.some((key) => key in ucp)) {
    throw new CommerceError('store_unavailable', 'the store sent a document that is not a UCP profile');
  }

  // Services arrive either as a list or as a map of name to its services; both
  // are the same thing to us.
  const declared = ucp.services;
  const services: unknown[] = Array.isArray(declared)
    ? declared
    : declared && typeof declared === 'object'
      ? Object.values(declared as Record<string, unknown>)
      : [];
  const endpoints = services
    .flatMap((service) => (Array.isArray(service) ? service : [service]))
    .map((service) => (service && typeof service === 'object' ? (service as Record<string, unknown>).endpoint : null))
    .map((endpoint) => absolute(base.toString(), endpoint))
    .filter((endpoint): endpoint is string => endpoint !== null);
  const endpoint = endpoints[0];
  if (!endpoint) throw new CommerceError('merchant_unsupported', 'the store advertises UCP but no endpoint to reach it');

  // Capabilities arrive as a map of name to its versions, or as a bare list.
  const declaredCapabilities = ucp.capabilities;
  const capabilities = Array.isArray(declaredCapabilities)
    ? declaredCapabilities
        .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>).name : entry))
        .filter((name): name is string => typeof name === 'string')
    : declaredCapabilities && typeof declaredCapabilities === 'object'
      ? Object.keys(declaredCapabilities as Record<string, unknown>)
      : [];
  const versions = ucp.supported_versions && typeof ucp.supported_versions === 'object'
    ? Object.keys(ucp.supported_versions as Record<string, unknown>)
    : [];
  return {
    version: typeof ucp.version === 'string' ? ucp.version : UCP_VERSION,
    versions,
    endpoint,
    services: Object.keys(
      declared && typeof declared === 'object' && !Array.isArray(declared) ? (declared as Record<string, unknown>) : {},
    ).length
      ? Object.keys(declared as Record<string, unknown>)
      : services.map((service) => {
          const entry = (Array.isArray(service) ? service[0] : service) as Record<string, unknown> | undefined;
          const name = entry?.name ?? entry?.spec;
          return typeof name === 'string' ? name : 'dev.ucp';
        }),
    capabilities,
  };
}

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

/**
 * Parse a JSON-RPC answer that may arrive as plain JSON or as a server-sent
 * event, which is how MCP over HTTP is usually delivered.
 */
async function readRpc(response: Response): Promise<JsonRpcResponse> {
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('text/event-stream')) {
    const text = await response.text();
    for (const line of text.split('\n')) {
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
    throw new CommerceError('store_unavailable', 'the store sent an event stream with no answer in it');
  }
  return (await response.json()) as JsonRpcResponse;
}

export class UcpMerchant {
  readonly #options: UcpClientOptions;
  #nextId = 1;

  constructor(options: UcpClientOptions) {
    if (!options.agentProfile.startsWith('https://')) {
      throw new CommerceError('invalid_input', 'the agent profile must be an https URI');
    }
    this.#options = options;
  }

  get profile(): UcpProfile {
    return this.#options.profile;
  }

  /** Ask the store what it can do. Useful before promising a person anything. */
  async tools(): Promise<UcpTool[]> {
    const listed = await this.#rpc<{ tools?: { name?: unknown; description?: unknown }[] }>('tools/list', {});
    return (listed.tools ?? [])
      .filter((tool) => typeof tool.name === 'string')
      .map((tool) => ({
        name: tool.name as string,
        description: typeof tool.description === 'string' ? tool.description : '',
      }));
  }

  /** One raw call, for a verb this client does not model yet. */
  async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    return (await this.#rpc<{ structuredContent?: T; content?: { text?: string }[] }>('tools/call', {
      name,
      arguments: { meta: this.#meta(), ...args },
    })) as unknown as T;
  }

  async search(query: string, context: { country?: string; language?: string; currency?: string } = {}): Promise<unknown> {
    const result = await this.call<{ content?: { text?: string }[] }>('search_catalog', {
      catalog: {
        query,
        ...(Object.keys(context).length > 0
          ? {
              context: {
                ...(context.country ? { address_country: context.country } : {}),
                ...(context.language ? { language: context.language } : {}),
                ...(context.currency ? { currency: context.currency } : {}),
              },
            }
          : {}),
      },
    });
    return unwrap(result);
  }

  async product(id: string): Promise<unknown> {
    const result = await this.call<{ content?: { text?: string }[] }>('get_product', { catalog: { id } });
    return unwrap(result);
  }

  async cart(items: { id: string; quantity: number }[]): Promise<unknown> {
    const result = await this.call<{ content?: { text?: string }[] }>('create_cart', {
      cart: { line_items: items.map((item) => ({ item: { id: item.id }, quantity: item.quantity })) },
    });
    return unwrap(result);
  }

  /**
   * Turn items into a checkout the store can price. A store wants the lines
   * themselves, not a cart id, and answers with totals plus whatever it still
   * needs — an address, a payment instrument — in `messages`.
   */
  async checkout(input: {
    items: { id: string; quantity: number }[];
    email?: string;
    phone?: string;
    fulfillment?: Record<string, unknown>;
  }): Promise<UcpCheckout> {
    const checkout: Record<string, unknown> = {
      line_items: input.items.map((item) => ({ item: { id: item.id }, quantity: item.quantity })),
    };
    if (input.email || input.phone) {
      checkout.buyer = {
        ...(input.email ? { email: input.email } : {}),
        ...(input.phone ? { phone_number: input.phone } : {}),
      };
    }
    if (input.fulfillment) checkout.fulfillment = input.fulfillment;
    const result = await this.call<{ structuredContent?: UcpCheckout; content?: { text?: string }[] }>('create_checkout', { checkout });
    const found = (result.structuredContent ?? unwrap(result)) as UcpCheckout;
    // A store often states the currency once, on the checkout, and leaves it off
    // each line; a caller should not have to know that.
    const currency = found.currency ?? '';
    const totals = Object.fromEntries(
      Object.entries(readTotals(found.totals)).map(([name, money]) => [name, { ...money, currency: money.currency || currency }]),
    );
    return { ...found, totals };
  }

  /** What the store has to be told before it will take payment. */
  async missing(checkoutId: string): Promise<UcpMessage[]> {
    const result = await this.call<{ structuredContent?: { messages?: UcpMessage[] } }>('get_checkout', { id: checkoutId });
    return result.structuredContent?.messages ?? [];
  }

  /**
   * Place the order. The idempotency key is the caller's, and must be the one
   * kept for this attempt: a retry with a new key is a second purchase.
   */
  async complete(checkoutId: string, idempotencyKey: string): Promise<unknown> {
    const result = await this.call<{ content?: { text?: string }[] }>('complete_checkout', {
      checkout: { id: checkoutId },
      meta: { ...this.#meta(), 'idempotency-key': idempotencyKey },
    });
    return unwrap(result);
  }

  async order(id: string): Promise<unknown> {
    const result = await this.call<{ content?: { text?: string }[] }>('get_order', { id });
    return unwrap(result);
  }

  #meta(): Record<string, unknown> {
    return { 'ucp-agent': { profile: this.#options.agentProfile } };
  }

  async #rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 20_000);
    try {
      const response = await fetchImpl(this.#options.profile.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.#nextId++, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new CommerceError(
          response.status === 429 ? 'rate_limited' : 'store_unavailable',
          `the store answered ${response.status} to ${method}`,
        );
      }
      const answer = await readRpc(response);
      if (answer.error) {
        throw new CommerceError('merchant_unsupported', answer.error.message ?? `${method} was refused by the store`);
      }
      if (answer.result === undefined) throw new CommerceError('store_unavailable', `${method} returned nothing`);
      const result = answer.result as { isError?: boolean; content?: { text?: string }[] } & Record<string, unknown>;
      if (result.isError) {
        const text = result.content?.find((part) => typeof part.text === 'string')?.text ?? '';
        throw new CommerceError('store_unavailable', text.trim() || `${method} failed at the store`);
      }
      return answer.result as T;
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      if ((error as Error)?.name === 'AbortError') {
        throw new CommerceError('outcome_unknown', `${method} did not answer in time; the store may or may not have acted`);
      }
      throw new CommerceError('store_unavailable', `${method} could not reach the store`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * UCP answers carry their payload as JSON in a text part. Returns the parsed
 * object, and the raw text when it is not JSON so a caller can still show it.
 */
function unwrap(result: unknown): unknown {
  const payload = result as { structuredContent?: unknown; content?: { text?: string }[] };
  if (payload?.structuredContent !== undefined) return payload.structuredContent;
  const text = payload?.content?.find((part) => typeof part.text === 'string')?.text;
  if (typeof text !== 'string') return result;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { text };
  }
}

/**
 * Totals arrive as a list of typed lines — `subtotal`, `delivery`, `tax`,
 * `total` — and a chat wants to read them by name.
 */
export function readTotals(raw: unknown): Record<string, UcpMoneyTotal> {
  if (!Array.isArray(raw)) {
    return raw && typeof raw === 'object' ? (raw as Record<string, UcpMoneyTotal>) : {};
  }
  const totals: Record<string, UcpMoneyTotal> = {};
  for (const line of raw) {
    const entry = line as { type?: unknown; amount?: unknown; currency?: unknown };
    if (typeof entry.type !== 'string' || typeof entry.amount !== 'number') continue;
    totals[entry.type] = { amount: entry.amount, currency: typeof entry.currency === 'string' ? entry.currency : '' };
  }
  return totals;
}

/** A price in minor units, read as a string the money helpers accept. */
export function minorToAmount(money: UcpMoney): string {
  if (!Number.isFinite(money.amount) || money.amount < 0) throw new CommerceError('invalid_input', 'a price must be a positive integer in minor units');
  const whole = Math.trunc(money.amount / 100);
  const cents = Math.abs(money.amount % 100);
  return `${whole}.${String(cents).padStart(2, '0')}`;
}
