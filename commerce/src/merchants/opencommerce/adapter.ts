/**
 * opencommerce as a merchant, so the whole existing pipeline reaches it.
 *
 * A search is the shopper's own words; the answer is products from real stores.
 * A quote picks the product they chose and reads the cart Agentcard built, with
 * the store's own total. Placing the order is the same call with `confirm: true`,
 * which is only ever sent after the person approved the exact cart they saw.
 *
 * Flights come through the same door: a cart holding only a flight carries the
 * airline's own `expires_at`, and no seat is booked until the person approves.
 */
import type {
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchItem,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import { CommerceError } from '../../core/errors.ts';
import { hashTerms } from '../../core/ids.ts';
import { moneyFromUnits, type Money } from '../../core/money.ts';
import {
  OpencommerceClient,
  type OpencommerceAnswer,
  type OpencommerceBuyInput,
  type OpencommerceCart,
  type OpencommerceProduct,
} from './client.ts';
import type { Traveler } from '../../core/merchant.ts';

export const OPENCOMMERCE_MERCHANT = 'opencommerce';
export const OPENCOMMERCE_ITEM_PREFIX = `${OPENCOMMERCE_MERCHANT}:`;

/** One product as the store named it, plus the store it came from. */
export function opencommerceItemId(productId: string, storeId?: string): string {
  const product = productId.trim();
  if (product === '') throw new CommerceError('invalid_input', 'a product id is required');
  const store = (storeId ?? '').trim();
  return `${OPENCOMMERCE_ITEM_PREFIX}${product}${store === '' ? '' : `@${store}`}`;
}

export function parseOpencommerceItemId(itemId: string): { productId: string; storeId?: string } {
  if (!itemId.startsWith(OPENCOMMERCE_ITEM_PREFIX)) {
    throw new CommerceError('invalid_input', 'an opencommerce item id starts with opencommerce:');
  }
  const rest = itemId.slice(OPENCOMMERCE_ITEM_PREFIX.length);
  const at = rest.indexOf('@');
  const productId = at === -1 ? rest : rest.slice(0, at);
  const storeId = at === -1 ? '' : rest.slice(at + 1);
  if (productId.trim() === '') throw new CommerceError('invalid_input', 'an opencommerce item id carries a product id');
  return { productId, ...(storeId === '' ? {} : { storeId }) };
}

function currencyOf(value: string | undefined): Money['currency'] {
  const upper = (value ?? 'USD').toUpperCase();
  return (upper === 'NGN' || upper === 'USD' || upper === 'USDC' ? upper : 'USD') as Money['currency'];
}

function moneyOf(cents: number | undefined, currency: string | undefined): Money | null {
  if (cents === undefined || !Number.isSafeInteger(cents) || cents <= 0) return null;
  try {
    return moneyFromUnits(cents, currencyOf(currency));
  } catch {
    return null;
  }
}

const ORDINALS = [
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth',
  'eighteenth', 'nineteenth', 'twentieth',
] as const;

/** How the server hears a position: a word it parses, or a number past twenty. */
function ordinal(position: number): string {
  return ORDINALS[position - 1] ?? `number ${position}`;
}

/** The departure time an airline names a flight by, from "… nonstop, 6:30am to 7:50am". */
export function departureTime(name: string | undefined): string | undefined {
  const match = /(\d{1,2}:\d{2}\s*(?:am|pm))/i.exec(name ?? '');
  return match?.[1]?.replace(/\s+/g, '').toLowerCase();
}

/**
 * The next thing to say to an airline, read from what it just asked.
 *
 * It asks in its own order and sometimes merges two questions into one, so the
 * answer follows the question rather than a fixed script. Null means it asked
 * something this code cannot answer, and the caller stops rather than guessing.
 */
export function nextFlightAnswer(reply: string, traveler: Traveler, time: string | undefined): string | null {
  const said = reply.toLowerCase();
  if (said.includes('date of birth') || said.includes('full name')) {
    return `the traveler is ${traveler.name}, born ${traveler.dateOfBirth}`;
  }
  if (said.includes('gender')) return traveler.gender;
  if (said.includes('email')) return traveler.email;
  if (said.includes('phone')) return traveler.phone;
  if (said.includes('which flight') || said.includes('reply with the time')) {
    return time === undefined ? null : `the ${time}`;
  }
  if (said.includes('do you want')) return 'yes';
  return null;
}

/** The cart a quote is about: the one holding the product, else the newest. */
function cartFor(answer: OpencommerceAnswer, productId?: string): OpencommerceCart | null {
  if (answer.carts.length === 0) return null;
  if (productId !== undefined) {
    const holding = answer.carts.find((cart) => (cart.items ?? []).some((line) => line.ref === productId));
    if (holding) return holding;
  }
  return answer.carts[answer.carts.length - 1] ?? null;
}

function totalOf(cart: OpencommerceCart): Money | null {
  const stated = moneyOf(cart.totalCents ?? cart.total?.amount_cents, cart.total?.currency ?? cart.currency);
  if (stated !== null) return stated;
  const subtotal = cart.subtotalCents ?? 0;
  const fees = cart.serviceFeesCents ?? 0;
  return moneyOf(subtotal + fees, cart.currency);
}

export interface OpencommerceAdapterOptions {
  readonly client: OpencommerceClient;
  /** How long a quote stands; the store's own cart is what it prices. */
  readonly quoteTtlSeconds?: number;
  readonly now?: () => number;
}

export class OpencommerceAdapter implements MerchantAdapter {
  readonly id = OPENCOMMERCE_MERCHANT;
  /** The person pays from their own card in the vault, approved by passkey. */
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['card_vault'];
  readonly allowlist: readonly string[] = [];
  readonly baskets = true;
  readonly #options: OpencommerceAdapterOptions;
  /**
   * What each shopper thread is in the middle of: the conversation the last answer
   * opened, and the shelf it showed, in order.
   *
   * Both are needed. The conversation is what makes a pick land on the list the
   * person saw, and the shelf is what turns a product id back into the position the
   * server understands — it picks by ordinal ("the second one"), not by id.
   */
  readonly #threads = new Map<string, { conversationId: string; products: readonly OpencommerceProduct[] }>();

  constructor(options: OpencommerceAdapterOptions) {
    this.#options = options;
  }

  get #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** One thread per person, so an open purchase is never shared between chats. */
  #thread(context: MerchantContext): string {
    return `bailey-${context.userId.slice(0, 16)}`;
  }

  /**
   * One shopper message, carrying the conversation the last answer opened.
   *
   * Without it the server reads a pick as the start of a new chat and asks what the
   * shopper wants, so the id is kept per thread and sent on every call after the
   * first. A restart only loses the thread, never an order.
   */
  async #ask(
    context: MerchantContext,
    input: Omit<OpencommerceBuyInput, 'shopperId' | 'threadId' | 'conversationId'>,
  ): Promise<OpencommerceAnswer> {
    const threadId = this.#thread(context);
    const open = this.#threads.get(threadId);
    const answer = await this.#options.client.buy({
      ...input,
      shopperId: context.userId,
      threadId,
      ...(open === undefined ? {} : { conversationId: open.conversationId }),
    });
    if (answer.conversation_id !== null) {
      this.#threads.set(threadId, {
        conversationId: answer.conversation_id,
        // A pick answers with the cart and no shelf, so the last shelf stands.
        products: answer.products.length > 0 ? answer.products : (open?.products ?? []),
      });
    }
    return answer;
  }

  /**
   * The shopper's own words for "that one", in the form the server acts on.
   *
   * It picks by position in the list it just showed, so the shelf is read back to
   * find where the product sits, and the quantity is stated in the same breath —
   * otherwise the store repeats the quantity from the original request.
   */
  /** The name the shelf gave a product, which is where a flight's time lives. */
  #productName(context: MerchantContext, productId: string): string | undefined {
    return this.#threads.get(this.#thread(context))?.products.find((product) => product.product_id === productId)?.name;
  }

  #pick(context: MerchantContext, productId: string, quantity: number): string {
    const products = this.#threads.get(this.#thread(context))?.products ?? [];
    const at = products.findIndex((product) => product.product_id === productId);
    if (at === -1) {
      throw new CommerceError(
        'not_found',
        'opencommerce no longer has that shelf in this chat; search again and pick from the new list',
        { product_id: productId },
      );
    }
    const count = Math.max(1, Math.trunc(quantity));
    return `the ${ordinal(at + 1)} one, quantity ${count}`;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const answer = await this.#ask(context, { ask: input.query, newOrder: false });
    const limit = Math.min(Math.max(input.limit, 1), 20);
    const items = answer.products.slice(0, limit).flatMap((product) => {
      const price = moneyOf(product.price?.amount_cents, product.price?.currency);
      if (price === null) return [];
      return [{
        id: opencommerceItemId(product.product_id, product.store),
        merchant: this.id,
        title: product.name,
        price,
        image: product.image_url ?? '',
        url: product.url ?? '',
      } satisfies SearchItem];
    });
    if (items.length === 0) {
      throw new CommerceError(
        'not_found',
        answer.reply.trim() !== ''
          ? `opencommerce found nothing to buy: ${answer.reply.trim().slice(0, 200)}`
          : `opencommerce found nothing for "${input.query}"`,
        { query: input.query.slice(0, 80), status: answer.status, next_action: answer.next_action },
      );
    }
    return { items, cached: false };
  }

  async item(id: string, context: MerchantContext): Promise<ItemDetail> {
    const { productId } = parseOpencommerceItemId(id);
    // The shelf the search showed is the product page: no second call, no waiting.
    const products = this.#threads.get(this.#thread(context))?.products ?? [];
    const product = products.find((entry) => entry.product_id === productId);
    const price = moneyOf(product?.price?.amount_cents, product?.price?.currency);
    if (product === undefined || price === null) {
      throw new CommerceError('not_found', 'opencommerce no longer lists that product; search again');
    }
    return {
      id,
      merchant: this.id,
      title: product.name,
      price,
      image: product.image_url ?? '',
      url: product.url ?? '',
      variants: [],
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    const { productId } = parseOpencommerceItemId(request.itemId);
    // Picking the product is what puts it in the cart; nothing is confirmed here.
    let answer = await this.#ask(context, {
      ask: this.#pick(context, productId, request.quantity),
      productId,
    });
    // A seat is not a parcel. The airline asks who is flying one question at a time,
    // then asks which flight again by its departure time, and builds no cart until
    // it has all of it. Each answer is chosen from the question it was asked, so a
    // store that merges two questions into one still gets answered.
    if (answer.carts.length === 0 && request.traveler !== undefined) {
      const traveler = request.traveler;
      const time = departureTime(this.#productName(context, productId));
      for (let turn = 0; turn < 8 && answer.carts.length === 0; turn += 1) {
        const said = nextFlightAnswer(answer.reply, traveler, time);
        if (said === null) break;
        answer = await this.#ask(context, { ask: said });
      }
    }
    if (answer.carts.length === 0 && request.traveler === undefined && /traveler|passenger|date of birth/i.test(answer.reply)) {
      throw new CommerceError(
        'invalid_input',
        'this is a seat, not a parcel: quote it with the traveler — name, date of birth, gender, email and phone',
        { reply: answer.reply.trim().slice(0, 300) },
      );
    }
    const cart = cartFor(answer, productId);
    const total = cart === null ? null : totalOf(cart);
    if (cart === null || total === null) {
      // The store said why in its own words — a delivery minimum, a pickup-only
      // item, a size it no longer has — and that is more use than a bare refusal.
      const said = answer.reply.trim();
      throw new CommerceError(
        'store_unavailable',
        said === '' ? 'opencommerce built no cart to price' : `opencommerce built no cart to price: ${said.slice(0, 300)}`,
        { status: answer.status, next_action: answer.next_action },
      );
    }
    const lines = (cart.items ?? []).flatMap((line) => {
      const unit = moneyOf(line.priceCents, cart.currency);
      if (unit === null || line.name === undefined) return [];
      return [{
        itemId: opencommerceItemId(line.ref ?? productId, cart.merchant),
        title: line.name,
        quantity: line.qty ?? 1,
        unitPrice: unit,
      }];
    });
    const first = lines[0];
    const subtotal = moneyOf(cart.subtotalCents, cart.currency) ?? total;
    const fees = moneyOf(cart.serviceFeesCents, cart.currency);
    const zero: Money = { currency: total.currency, units: 0 };
    const now = this.#now;
    return {
      merchant: this.id,
      itemId: request.itemId,
      title: first?.title ?? cart.merchant_name ?? 'opencommerce order',
      quantity: first?.quantity ?? request.quantity,
      unitPrice: first?.unitPrice ?? total,
      subtotal,
      fees: { delivery: zero, service: fees ?? zero, other: [] },
      total,
      // The store states an estimate until it has the address; the person approves a
      // ceiling, and the cart they see is the number they approve.
      totalIsFinal: cart.total_is_estimate !== true && cart.totalIsEstimate !== true && cart.total_status !== 'estimate',
      paymentMethod: 'vaulted_card',
      mode: 'handoff',
      delivery: {
        // A seat is not delivered, so what the person approves is who is flying.
        summary: request.traveler !== undefined
          ? `${request.traveler.name}, born ${request.traveler.dateOfBirth}`
          : request.delivery.type === 'address'
            ? `${request.delivery.address.city}, ${request.delivery.address.state}`
            : `${request.delivery.coordinates.latitude.toFixed(4)}, ${request.delivery.coordinates.longitude.toFixed(4)}`,
        targetHash: hashTerms(request.traveler ?? request.delivery),
      },
      createdAt: now,
      expiresAt: now + (this.#options.quoteTtlSeconds ?? 90) * 1000,
      ...(lines.length > 1 ? { lines } : {}),
    };
  }

  /**
   * The confirmation. `confirm: true` is the person's yes to the cart they saw, and
   * it is the only thing that books a seat or places an order.
   */
  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    const { productId } = parseOpencommerceItemId(request.terms.itemId);
    const answer = await this.#ask(context, {
      ask: 'yes, place the order',
      productId,
      confirm: true,
    });
    if (answer.status === 'declined') {
      throw new CommerceError('payment_failed', `opencommerce declined the order: ${answer.decline_code ?? 'no reason given'}`, {
        decline_code: answer.decline_code,
      });
    }
    if (answer.order_id !== null) return { merchantOrderId: answer.order_id };
    // An approval link is the person's next step, not an order: hand back the
    // conversation so the caller can read it rather than claiming a purchase.
    const approval = answer.links.find((link) => link.kind === 'approval');
    if (approval !== undefined) {
      throw new CommerceError('approval_required', 'the person approves this purchase on the link before anything is charged', {
        approval_url: approval.url,
        conversation_id: answer.conversation_id,
      });
    }
    throw new CommerceError('store_unavailable', 'opencommerce did not place the order', {
      status: answer.status,
      next_action: answer.next_action,
      conversation_id: answer.conversation_id,
    });
  }

  async getStatus(ref: MerchantOrderRef): Promise<MerchantStatus | null> {
    // The order id is Agentcard's; reading it needs the shopper, which a status read
    // does not carry. The caller reads the order through opencommerce instead.
    return ref.merchantOrderId === '' ? null : null;
  }
}
