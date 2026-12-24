/**
 * Agentcard's opencommerce: one call that shops millions of stores.
 *
 * The protocol is a single `POST /buy` per shopper message. It searches, picks,
 * builds a cart or confirms, depending on what the shopper said, and answers with
 * the carts, the products, the links the shopper must open and the one step to ask
 * them for next. Nothing here invents a price: every amount comes back from the
 * store through Agentcard.
 *
 * The credential is the same client id and secret the vault uses, exchanged for a
 * platform token. A sandbox client runs the whole flow against real stores and
 * stops before payment, so a test costs nothing and proves the shape.
 */
import { CommerceError } from '../../core/errors.ts';

const DEFAULT_BASE = 'https://api.agentcard.sh';
const TOKEN_PATH = '/api/v2/oauth/token';
const BUY_PATH = '/buy';
const CONVERSATIONS_PATH = '/buy/conversations';
const KYC_PATH = '/api/v2/kyc';
/**
 * How long one shopper message may take. Agentcard's own budget for a turn is
 * 110 seconds, after which it answers with `turn_continues` rather than holding
 * the call; this waits past that so the answer arrives instead of being cut off.
 */
const DEFAULT_TIMEOUT_MS = 130_000;
/** How often the conversation is read while a turn still runs. */
const DEFAULT_POLL_MS = 5_000;
/** How long a turn that answered `turn_continues` is waited on before giving up. */
const DEFAULT_TURN_WAIT_MS = 60_000;

/** What the shopper has to do next, as Agentcard names it. */
export type OpencommerceNextAction =
  | 'shipping_details'
  | 'guest_details'
  | 'store_login'
  | 'add_card'
  | 'confirm'
  | 'verification_code'
  | 'approve';

export type OpencommerceStatus =
  | 'needs_input'
  | 'needs_card'
  | 'approval_sent'
  | 'placing'
  | 'order_placed'
  | 'approved_not_charged'
  | 'declined';

export interface OpencommerceLink {
  readonly kind: 'add_card' | 'approval' | 'store_login';
  readonly url: string;
  readonly expires_at?: string;
  readonly store?: string;
}

export interface OpencommerceProduct {
  readonly product_id: string;
  readonly name: string;
  readonly store?: string;
  readonly price?: { readonly amount_cents?: number; readonly currency?: string };
  readonly price_text?: string;
  readonly url?: string;
  readonly image_url?: string;
}

export interface OpencommerceLine {
  readonly name?: string;
  readonly qty?: number;
  readonly priceCents?: number;
  readonly lineTotalCents?: number;
  readonly ref?: string;
  readonly url?: string;
  readonly line_id?: string;
}

export interface OpencommerceCart {
  readonly merchant?: string;
  readonly merchant_name?: string;
  readonly currency?: string;
  readonly items?: readonly OpencommerceLine[];
  readonly subtotalCents?: number;
  readonly serviceFeesCents?: number;
  readonly total?: { readonly amount_cents?: number; readonly currency?: string };
  /** The live cart's own total, fees included. */
  readonly totalCents?: number;
  /** The short code naming this exact cart at this price; it changes when the store re-prices. */
  readonly hash?: string;
  readonly total_status?: string;
  readonly total_is_estimate?: boolean;
  readonly totalIsEstimate?: boolean;
  /** The airline's deadline, on a cart that holds only a flight. */
  readonly expires_at?: string;
}

export interface OpencommerceAnswer {
  readonly status: OpencommerceStatus;
  readonly reply: string;
  readonly next_action: OpencommerceNextAction | null;
  readonly links: readonly OpencommerceLink[];
  readonly link_sent: boolean;
  readonly products: readonly OpencommerceProduct[];
  readonly stores: readonly { readonly store_id: string; readonly name?: string; readonly url?: string }[];
  readonly carts: readonly OpencommerceCart[];
  readonly grand_totals: readonly { readonly amount_cents?: number; readonly currency?: string }[];
  readonly conversation_id: string | null;
  readonly order_id: string | null;
  readonly turn_continues: boolean;
  readonly error_code: string | null;
  readonly decline_code: string | null;
}

/**
 * Where a shopper's identity verification stands. Every actionable status carries
 * the hosted page that collects what the check still needs; the link is short-lived
 * and is read fresh rather than stored.
 */
export interface OpencommerceKyc {
  readonly status: string;
  readonly iframeUrl: string | null;
  readonly requiredFields: readonly string[];
  readonly reason: string | null;
}

export interface OpencommerceBuyInput {
  /** The shopper's own words. A link they sent goes in whole. */
  readonly ask: string;
  /** Our stable id for the person; the same value on every call for them. */
  readonly shopperId: string;
  /** Our id for the chat, so one open purchase exists per person and thread. */
  readonly threadId: string;
  /** True only on the shopper's yes to the cart they were shown. */
  readonly confirm?: boolean;
  /** True only when they drop the open cart and ask for something unrelated. */
  readonly newOrder?: boolean;
  /** The product they picked from the last answer. Never with a store id. */
  readonly productId?: string;
  /** The store they picked from the last answer. Never with a product id. */
  readonly storeId?: string;
  /** Where an add-a-card or approval page sends them when it is done. */
  readonly returnUrl?: string;
  /**
   * The conversation the last answer opened. The server keeps one open purchase per
   * shopper and thread, and only finds the shelf it just showed when this comes back.
   */
  readonly conversationId?: string;
  /**
   * Continue the shopper's newest open conversation in this thread instead of
   * starting one. A process that restarted has no conversation id to send, and the
   * thread still holds the purchase the person was answering.
   */
  readonly resume?: boolean;
}

export interface OpencommerceOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  /** The API origin; tests point it at a fixture. */
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  /**
   * How long one shopper message may take. A search through Agentcard is a model
   * call on their side and has been measured at 20–60s, so this is generous; it
   * exists so a stuck call fails as a store error instead of holding a request
   * open forever.
   */
  readonly timeoutMs?: number;
  /** How often the conversation is read while a turn still runs. */
  readonly pollMs?: number;
  /** How long to wait for a turn that answered `turn_continues` or `turn_in_progress`. */
  readonly turnWaitMs?: number;
  /** The wait between reads; tests replace it so a poll costs nothing. */
  readonly sleep?: (ms: number) => Promise<void>;
}

interface RawAnswer {
  catalog?: { items?: unknown } | null;
  active_cart?: Record<string, unknown> | null;
  approval_url?: string | null;
  add_card_url?: string | null;
  store_login_url?: string | null;
  charge_up_to_cents?: number | null;
  estimated_total_cents?: number | null;
  messages?: unknown;
  status?: string;
  reply?: string;
  next_action?: string | null;
  links?: unknown;
  link_sent?: boolean;
  products?: unknown;
  stores?: unknown;
  carts?: unknown;
  cart?: Record<string, unknown> | null;
  grand_totals?: unknown;
  conversation_id?: string | null;
  order_id?: string | null;
  turn_continues?: boolean;
  error_code?: string | null;
  decline_code?: string | null;
  /** A refusal's own code, such as test_card_missing, and its message. */
  code?: string | null;
  error?: string | null;
}

interface RawConversation {
  conversation_id?: string | null;
  status?: string;
  turn_in_progress?: boolean;
  cart_building?: unknown;
  last_checkout?: Record<string, unknown> | null;
  orders?: unknown;
  carts?: unknown;
  stores?: unknown;
  grand_totals?: unknown;
  latest_reply?: Record<string, unknown> | null;
  error?: string | null;
  error_code?: string | null;
}

interface RawKyc {
  object?: string;
  status?: string;
  iframe_url?: string | null;
  required_fields?: unknown;
  reason?: string | null;
  error?: string | null;
  code?: string | null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * A list the server stated either as an array or as one object holding `items`.
 * Food delivery answers `stores` as `{ merchant, merchant_name, items: [...] }`
 * and an answer with none states `null`; both read as the rows they hold.
 */
function rows(value: unknown): Array<Record<string, unknown>> {
  const listed = Array.isArray(value)
    ? value
    : value !== null && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).items)
      ? ((value as Record<string, unknown>).items as unknown[])
      : [];
  return listed.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object');
}

/** The first sentence a reply carried, whether as one string or a list of them. */
function firstText(value: unknown): string | undefined {
  if (typeof value === 'string') return text(value);
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const said = typeof entry === 'string' ? text(entry) : text((entry as Record<string, unknown> | null)?.text);
    if (said !== undefined) return said;
  }
  return undefined;
}

function money(value: unknown): { amount_cents?: number; currency?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const cents = Number(row.amount_cents ?? row.amountCents ?? NaN);
  const currency = text(row.currency);
  if (!Number.isSafeInteger(cents) && currency === undefined) return undefined;
  return {
    ...(Number.isSafeInteger(cents) ? { amount_cents: cents } : {}),
    ...(currency === undefined ? {} : { currency }),
  };
}

function line(value: Record<string, unknown>): OpencommerceLine {
  const qty = Number(value.qty ?? value.quantity ?? NaN);
  const price = Number(value.priceCents ?? value.price_cents ?? NaN);
  const total = Number(value.lineTotalCents ?? value.line_total_cents ?? NaN);
  return {
    ...(text(value.name) === undefined ? {} : { name: text(value.name) }),
    ...(Number.isSafeInteger(qty) ? { qty } : {}),
    ...(Number.isSafeInteger(price) ? { priceCents: price } : {}),
    ...(Number.isSafeInteger(total) ? { lineTotalCents: total } : {}),
    ...(text(value.ref) === undefined ? {} : { ref: text(value.ref) }),
    ...(text(value.url) === undefined ? {} : { url: text(value.url) }),
    ...(text(value.line_id) === undefined ? {} : { line_id: text(value.line_id) }),
  };
}

function cart(value: Record<string, unknown>): OpencommerceCart {
  const items = Array.isArray(value.items) ? value.items : [];
  const subtotal = Number(value.subtotalCents ?? value.subtotal_cents ?? NaN);
  const fees = Number(value.serviceFeesCents ?? value.service_fees_cents ?? NaN);
  return {
    ...(text(value.merchant) === undefined ? {} : { merchant: text(value.merchant) }),
    ...(text(value.merchant_name) === undefined ? {} : { merchant_name: text(value.merchant_name) }),
    ...(text(value.currency) === undefined ? {} : { currency: text(value.currency) }),
    items: items.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map(line),
    ...(Number.isSafeInteger(subtotal) ? { subtotalCents: subtotal } : {}),
    ...(Number.isSafeInteger(fees) ? { serviceFeesCents: fees } : {}),
    ...(money(value.total) === undefined ? {} : { total: money(value.total) }),
    ...(Number.isSafeInteger(Number(value.totalCents ?? value.total_cents ?? NaN))
      ? { totalCents: Number(value.totalCents ?? value.total_cents) }
      : {}),
    ...(text(value.hash) === undefined ? {} : { hash: text(value.hash) }),
    ...(text(value.total_status) === undefined ? {} : { total_status: text(value.total_status) }),
    ...(typeof value.total_is_estimate === 'boolean' ? { total_is_estimate: value.total_is_estimate } : {}),
    ...(typeof value.totalIsEstimate === 'boolean' ? { totalIsEstimate: value.totalIsEstimate } : {}),
    ...(text(value.expires_at) === undefined ? {} : { expires_at: text(value.expires_at) }),
  };
}

function readProducts(listed: Array<Record<string, unknown>>): OpencommerceProduct[] {
  return listed.flatMap((entry) => {
    const id = text(entry.ref) ?? text(entry.product_id);
    const name = text(entry.name);
    if (id === undefined || name === undefined) return [];
    const store = entry.store && typeof entry.store === 'object'
      ? text((entry.store as Record<string, unknown>).name) ?? text((entry.store as Record<string, unknown>).id)
      : text(entry.store);
    const cents = Number(entry.priceCents ?? entry.price_cents ?? NaN);
    const currency = text(entry.currency);
    const price = Number.isSafeInteger(cents)
      ? { amount_cents: cents, ...(currency === undefined ? {} : { currency }) }
      : money(entry.price);
    return [{
      product_id: id,
      name,
      ...(store === undefined ? {} : { store }),
      ...(price === undefined ? {} : { price }),
      ...(text(entry.price_text) === undefined ? {} : { price_text: text(entry.price_text) }),
      ...(text(entry.url) === undefined ? {} : { url: text(entry.url) }),
      ...(text(entry.image_url) === undefined ? {} : { image_url: text(entry.image_url) }),
    }];
  });
}

/**
 * The stores an answer presents to pick from. A store choice names its id as
 * `id` and its page as `store_page_url`; the documented `store_id` and `url`
 * are kept as fallbacks.
 */
function readStores(value: unknown): OpencommerceAnswer['stores'] {
  return rows(value).flatMap((entry) => {
    const id = text(entry.store_id) ?? text(entry.id);
    if (id === undefined) return [];
    const name = text(entry.name);
    const url = text(entry.url) ?? text(entry.store_page_url);
    return [{
      store_id: id,
      ...(name === undefined ? {} : { name }),
      ...(url === undefined ? {} : { url }),
    }];
  });
}

/**
 * The answer, in the shape this code reads.
 *
 * The live server states products under `catalog.items` with a `ref` rather than a
 * `product_id`, prices in `priceCents` beside a lowercase currency, and the cart's
 * total as `totalCents`. All of that is read here, and the documented spellings are
 * kept as fallbacks so a shape change does not silently empty a shelf.
 */
export function readAnswer(raw: RawAnswer): OpencommerceAnswer {
  const listedCarts = rows(raw.carts);
  const carts = listedCarts.length > 0
    ? listedCarts
    : raw.cart && typeof raw.cart === 'object'
      ? [raw.cart]
      : raw.active_cart && typeof raw.active_cart === 'object'
        ? [raw.active_cart]
        : [];
  const catalogItems = rows(raw.catalog?.items);
  const listed = catalogItems.length > 0 ? catalogItems : rows(raw.products);
  const links: OpencommerceLink[] = [];
  if (text(raw.add_card_url) !== undefined) links.push({ kind: 'add_card', url: text(raw.add_card_url) as string });
  if (text(raw.approval_url) !== undefined) links.push({ kind: 'approval', url: text(raw.approval_url) as string });
  if (text(raw.store_login_url) !== undefined) links.push({ kind: 'store_login', url: text(raw.store_login_url) as string });
  return {
    status: (text(raw.status) ?? 'needs_input') as OpencommerceStatus,
    reply: text(raw.reply) ?? firstText(raw.messages) ?? '',
    next_action: (text(raw.next_action) ?? null) as OpencommerceNextAction | null,
    links: [
      ...links,
      ...rows(raw.links).flatMap((entry) => {
        const url = text(entry.url);
        const kind = text(entry.kind);
        if (url === undefined || kind === undefined) return [];
        return [{
          kind: kind as OpencommerceLink['kind'],
          url,
          ...(text(entry.expires_at) === undefined ? {} : { expires_at: text(entry.expires_at) }),
          ...(text(entry.store) === undefined ? {} : { store: text(entry.store) }),
        }];
      }),
    ],
    link_sent: raw.link_sent === true || links.length > 0,
    products: readProducts(listed),
    stores: readStores(raw.stores),
    carts: carts.map(cart),
    grand_totals: rows(raw.grand_totals).flatMap((entry) => {
      const value = money(entry);
      return value === undefined ? [] : [value];
    }),
    conversation_id: text(raw.conversation_id) ?? null,
    order_id: text(raw.order_id) ?? null,
    turn_continues: raw.turn_continues === true,
    error_code: text(raw.error_code) ?? null,
    decline_code: text(raw.decline_code) ?? null,
  };
}

/**
 * Where a conversation stands, in the shape a buy answer has.
 *
 * A turn that outlives Agentcard's own budget answers `turn_continues` with no
 * cart yet; the conversation it names holds the cart, the reply and the link
 * once the turn ends, so the answer is read from there.
 */
export function readConversation(raw: RawConversation): OpencommerceAnswer {
  const reply = raw.latest_reply !== null && typeof raw.latest_reply === 'object' ? raw.latest_reply : null;
  const checkout = raw.last_checkout !== null && typeof raw.last_checkout === 'object' ? raw.last_checkout : null;
  const orders = rows(raw.orders);
  const orderId = text(orders[0]?.order_id) ?? text(checkout?.order_id);
  const links: OpencommerceLink[] = [];
  if (text(checkout?.add_card_url) !== undefined) links.push({ kind: 'add_card', url: text(checkout?.add_card_url) as string });
  if (text(checkout?.approval_url) !== undefined) links.push({ kind: 'approval', url: text(checkout?.approval_url) as string });
  if (text(checkout?.store_login_url) !== undefined) links.push({ kind: 'store_login', url: text(checkout?.store_login_url) as string });
  const carts = rows(raw.carts);
  const status = (orderId !== undefined ? 'order_placed' : text(checkout?.status) ?? 'needs_input') as OpencommerceStatus;
  const nextAction = text(checkout?.next_action)
    ?? (links.some((link) => link.kind === 'approval')
      ? 'approve'
      : links.some((link) => link.kind === 'add_card')
        ? 'add_card'
        : status === 'needs_input' && carts.length > 0
          ? 'confirm'
          : null);
  const catalogRaw = reply?.catalog;
  const catalog = catalogRaw !== null && typeof catalogRaw === 'object' ? (catalogRaw as Record<string, unknown>) : null;
  return {
    status,
    reply: text(reply?.text) ?? firstText(reply?.messages) ?? '',
    next_action: nextAction as OpencommerceNextAction | null,
    links,
    link_sent: links.length > 0,
    products: readProducts(rows(catalog?.items)),
    stores: readStores(raw.stores),
    carts: carts.map(cart),
    grand_totals: rows(raw.grand_totals).flatMap((entry) => {
      const value = money(entry);
      return value === undefined ? [] : [value];
    }),
    conversation_id: text(raw.conversation_id) ?? null,
    order_id: orderId ?? null,
    turn_continues: false,
    error_code: null,
    decline_code: text(checkout?.decline_code) ?? null,
  };
}

export class OpencommerceClient {
  readonly #options: OpencommerceOptions;
  #token: { value: string; expiresAt: number } | null = null;

  constructor(options: OpencommerceOptions) {
    if (!options.clientId || !options.clientSecret) {
      throw new Error('opencommerce needs the Agentcard client id and secret');
    }
    this.#options = options;
  }

  get #base(): string {
    return (this.#options.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
  }

  get #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  async #accessToken(): Promise<string> {
    if (this.#token && this.#now < this.#token.expiresAt) return this.#token.value;
    const doFetch = this.#options.fetchImpl ?? fetch;
    const response = await doFetch(`${this.#base}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.#options.clientId,
        client_secret: this.#options.clientSecret,
      }),
    }).catch((error: unknown) => {
      throw new CommerceError('store_unavailable', `opencommerce could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`);
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!response.ok || !body.access_token) {
      throw new CommerceError('merchant_unsupported', 'Agentcard refused the opencommerce token', {
        status: response.status,
      });
    }
    const ttl = Math.max(60, (body.expires_in ?? 3600) - 60) * 1000;
    this.#token = { value: body.access_token, expiresAt: this.#now + ttl };
    return body.access_token;
  }

  /**
   * One shopper message. The same call searches, picks, carts and confirms; what it
   * did comes back in `status`, and what the shopper must do next in `next_action`.
   *
   * A turn that outlives Agentcard's own budget answers `turn_continues` with no
   * cart yet. The conversation it names holds the cart, the reply and the link
   * once the turn ends, so the answer is read from there instead of sending the
   * same message again.
   */
  async buy(input: OpencommerceBuyInput): Promise<OpencommerceAnswer> {
    const answer = await this.#send(input);
    if (answer.turn_continues && answer.conversation_id !== null) {
      const conversation = await this.#waitForTurn(answer.conversation_id, input.shopperId);
      if (conversation === null) {
        throw new CommerceError('store_unavailable', 'opencommerce is still working on this message; try again in a moment', {
          code: 'turn_continues',
          conversation_id: answer.conversation_id,
        });
      }
      return readConversation(conversation);
    }
    return answer;
  }

  /** One POST /buy, waiting out a turn already running and sending it once more. */
  async #send(input: OpencommerceBuyInput, retried = false): Promise<OpencommerceAnswer> {
    const doFetch = this.#options.fetchImpl ?? fetch;
    const token = await this.#accessToken();
    const response = await doFetch(`${this.#base}${BUY_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      body: JSON.stringify({
        ask: input.ask,
        external_user_id: input.shopperId,
        thread_id: input.threadId,
        ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
        ...(input.newOrder === undefined ? {} : { new_order: input.newOrder }),
        ...(input.productId === undefined ? {} : { product_id: input.productId }),
        ...(input.storeId === undefined ? {} : { store_id: input.storeId }),
        ...(input.conversationId === undefined ? {} : { conversation_id: input.conversationId }),
        ...(input.resume === true ? { resume: true } : {}),
        ...(input.returnUrl === undefined ? {} : { return_url: input.returnUrl }),
      }),
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new CommerceError('store_unavailable', 'opencommerce did not answer in time; the turn may still be running on their side', { timeout: true });
      }
      throw new CommerceError('store_unavailable', `opencommerce could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`);
    });
    const body = (await response.json().catch(() => null)) as RawAnswer | null;
    if (body === null) {
      throw new CommerceError('store_unavailable', `opencommerce answered ${response.status} with no body`);
    }
    if (response.status === 401) {
      throw new CommerceError('unauthorized', 'Agentcard refused the opencommerce token; check the client credentials');
    }
    if (!response.ok) {
      const code = text(body.code) ?? text(body.error_code);
      const conversationId = text(body.conversation_id) ?? input.conversationId;
      if (!retried && code === 'turn_in_progress' && conversationId !== undefined) {
        // An earlier message for this shopper is still running: wait for it to
        // finish, then send this one once. A confirm is never sent again — the
        // turn that was running may be the confirm itself, and the conversation
        // says what it did.
        const done = await this.#waitForTurn(conversationId, input.shopperId);
        if (done !== null) return input.confirm === true ? readConversation(done) : this.#send(input, true);
        throw new CommerceError('store_unavailable', 'opencommerce is still working on the last message for this shopper; try again in a moment', {
          code: 'turn_in_progress',
          conversation_id: conversationId,
        });
      }
      const said = text(body.reply) ?? text(body.error) ?? text(body.error_code) ?? `HTTP ${response.status}`;
      throw new CommerceError('merchant_unsupported', `opencommerce refused the purchase: ${said}`, {
        status: response.status,
        error_code: text(body.error_code) ?? text(body.code) ?? null,
        decline_code: text(body.decline_code) ?? null,
      });
    }
    const answer = readAnswer(body);
    if (!retried && !answer.turn_continues && answer.error_code === 'turn_in_progress' && answer.conversation_id !== null) {
      const done = await this.#waitForTurn(answer.conversation_id, input.shopperId);
      if (done !== null) return input.confirm === true ? readConversation(done) : this.#send(input, true);
      throw new CommerceError('store_unavailable', 'opencommerce is still working on the last message for this shopper; try again in a moment', {
        code: 'turn_in_progress',
        conversation_id: answer.conversation_id,
      });
    }
    return answer;
  }

  /** Reads the conversation until no turn runs, or the wait runs out. */
  async #waitForTurn(conversationId: string, shopperId: string): Promise<RawConversation | null> {
    const waitMs = Math.max(0, this.#options.turnWaitMs ?? DEFAULT_TURN_WAIT_MS);
    const pollMs = Math.max(1, this.#options.pollMs ?? DEFAULT_POLL_MS);
    const sleep = this.#options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = this.#now + waitMs;
    for (;;) {
      const conversation = await this.#conversation(conversationId, shopperId);
      if (conversation.turn_in_progress !== true) return conversation;
      if (this.#now >= deadline) {
        // The other agent already said something. That is the answer, not a timeout.
        const reply = conversation.latest_reply;
        const said = reply !== null && typeof reply === 'object'
          ? text(reply.text) ?? firstText(reply.messages)
          : undefined;
        return said === undefined ? null : conversation;
      }
      await sleep(pollMs);
    }
  }

  /**
   * Where the shopper's identity verification stands, and the hosted page that
   * collects whatever it still needs. A purchase that needs a card issued in the
   * shopper's name is refused with `kyc_required` until this check passes.
   */
  async kyc(userId: string): Promise<OpencommerceKyc> {
    const doFetch = this.#options.fetchImpl ?? fetch;
    const token = await this.#accessToken();
    const url = `${this.#base}${KYC_PATH}?user_id=${encodeURIComponent(userId)}`;
    const response = await doFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new CommerceError('store_unavailable', 'Agentcard did not answer the identity check in time', { timeout: true });
      }
      throw new CommerceError('store_unavailable', `Agentcard could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`);
    });
    const body = (await response.json().catch(() => null)) as RawKyc | null;
    if (body === null) {
      throw new CommerceError('store_unavailable', `Agentcard answered ${response.status} with no body`);
    }
    if (response.status === 401) {
      throw new CommerceError('unauthorized', 'Agentcard refused the opencommerce token; check the client credentials');
    }
    if (!response.ok) {
      const said = text(body.error) ?? text(body.code) ?? `HTTP ${response.status}`;
      throw new CommerceError('merchant_unsupported', `Agentcard refused to read the identity check: ${said}`, {
        status: response.status,
      });
    }
    return {
      status: text(body.status) ?? 'unknown',
      iframeUrl: text(body.iframe_url) ?? null,
      requiredFields: Array.isArray(body.required_fields)
        ? body.required_fields.filter((field): field is string => typeof field === 'string')
        : [],
      reason: text(body.reason) ?? null,
    };
  }

  async #conversation(conversationId: string, shopperId: string): Promise<RawConversation> {
    const doFetch = this.#options.fetchImpl ?? fetch;
    const token = await this.#accessToken();
    const url = `${this.#base}${CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}?external_user_id=${encodeURIComponent(shopperId)}`;
    const response = await doFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new CommerceError('store_unavailable', 'opencommerce did not answer in time; the turn may still be running on their side', { timeout: true });
      }
      throw new CommerceError('store_unavailable', `opencommerce could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`);
    });
    const body = (await response.json().catch(() => null)) as RawConversation | null;
    if (body === null) {
      throw new CommerceError('store_unavailable', `opencommerce answered ${response.status} with no body`);
    }
    if (response.status === 401) {
      throw new CommerceError('unauthorized', 'Agentcard refused the opencommerce token; check the client credentials');
    }
    if (!response.ok) {
      const said = text(body.error) ?? text(body.error_code) ?? `HTTP ${response.status}`;
      throw new CommerceError('merchant_unsupported', `opencommerce refused to read the conversation: ${said}`, {
        status: response.status,
      });
    }
    return body;
  }
}
