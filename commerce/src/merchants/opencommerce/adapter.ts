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
  Address,
  DeliveryTarget,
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
import { compareMoney, formatMoney, moneyFromUnits, type Money } from '../../core/money.ts';
import {
  OpencommerceClient,
  type OpencommerceAnswer,
  type OpencommerceBuyInput,
  type OpencommerceCart,
  type OpencommerceKyc,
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

/** How the server hears a choice: the product's place on the shelf and how many. */
function pickWords(position: number, quantity: number): string {
  return `the ${ordinal(position + 1)} one, quantity ${Math.max(1, Math.trunc(quantity))}`;
}

/** The departure time an airline names a flight by, from "… nonstop, 6:30am to 7:50am". */
export function departureTime(name: string | undefined): string | undefined {
  const match = /(\d{1,2}:\d{2}\s*(?:am|pm))/i.exec(name ?? '');
  return match?.[1]?.replace(/\s+/g, '').toLowerCase();
}

/**
 * What the shopping agent already said, in words Bailey can say as its own finding.
 *
 * A sold-out seat, room or time is named, and another time is offered when the
 * reply did not already offer one. Nothing here is attributed to the other agent.
 */
export function spokenFinding(
  reply: string,
  decline?: string | null,
  error?: string | null,
): { say: string; gone: boolean } | null {
  const said = reply.trim();
  const code = `${decline ?? ''} ${error ?? ''}`;
  const gone = /sold[_\s-]?out|out_of_stock|offer_expired|offer_gone/i.test(code)
    || /sold out|no longer available|no longer offered|fully booked|no seats left|fare is gone|not available at that time/i.test(said);
  if (said === '' && !gone) return null;
  if (!gone) return { say: said, gone: false };
  const base = said !== '' ? said : 'That one is sold out.';
  const say = /another time|when else|different (time|date|day|flight|room)/i.test(base)
    ? base
    : `${base} I can look for another time if you tell me when else works.`;
  return { say, gone: true };
}

const SAY_AS_OWN =
  'Say say_this as your own finding, not as a quote from another agent and not as a timeout. If the time, seat or room is gone, offer another time named in say_this, or ask when else they can go, then search that.';

/** The store's own words, short enough to hand back with a link or an order number. */
function storeReply(answer: OpencommerceAnswer): { reply: string } | Record<string, never> {
  const said = answer.reply.trim();
  return said === '' ? {} : { reply: said.slice(0, 500) };
}

/**
 * Whether this reply is still asking who is flying. A priced seat can ask again
 * at the booking, in words the quote never saw ("full legal name", "passenger's
 * details"), and those are the same five fields the quote already holds.
 */
export function needsPassenger(reply: string): boolean {
  const said = reply.toLowerCase();
  if (/details are saved|passenger saved|which flight|reply with the time|do you want/.test(said)) return false;
  if (/don'?t have the passenger|do not have the passenger|passenger'?s details|full legal name|as it appears/.test(said)) return true;
  return /\b(full name|legal name|date of birth|gender|e-?mail|phone)\b/.test(said) && /\?|needs|need |ask/.test(said);
}

/** Every field an airline asks for, in one answer, when it says it has none of them. */
function travelerLine(traveler: Traveler): string {
  return `the traveler is ${traveler.name}, born ${traveler.dateOfBirth}, gender ${traveler.gender}, email ${traveler.email}, phone ${traveler.phone}`;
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
  const asksName = /full name|legal name|as it appears|passenger/.test(said);
  const asksDob = /date of birth|\bdob\b|\bborn\b/.test(said);
  const asksGender = /\bgender\b/.test(said);
  const asksEmail = /e-?mail/.test(said);
  const asksPhone = /\bphone\b/.test(said);
  // "I don't have the passenger's details" is every field, not only the name it
  // names next. Sending one field is how the booking asks for the same person again.
  if (/don'?t have the passenger|do not have the passenger|passenger'?s details/.test(said)) {
    return travelerLine(traveler);
  }
  if (asksName || asksDob) {
    const parts = [`the traveler is ${traveler.name}, born ${traveler.dateOfBirth}`];
    if (asksGender) parts.push(`gender ${traveler.gender}`);
    if (asksEmail) parts.push(`email ${traveler.email}`);
    if (asksPhone) parts.push(`phone ${traveler.phone}`);
    return parts.join(', ');
  }
  if (asksGender) return traveler.gender;
  if (asksEmail) return traveler.email;
  if (asksPhone) return traveler.phone;
  if (said.includes('which flight') || said.includes('reply with the time')) {
    return time === undefined ? null : `the ${time}`;
  }
  if (said.includes('do you want')) return 'yes';
  return null;
}

/**
 * The cart a quote is about: one holding only the product asked for, at the
 * quantity asked for. A cart holding something else, or more of it, is an earlier
 * basket the conversation still has open, and pricing it would quote the wrong
 * thing.
 */
function cartFor(answer: OpencommerceAnswer, productId: string, quantity: number): OpencommerceCart | null {
  return answer.carts.find((cart) => {
    const items = cart.items ?? [];
    if (items.length === 0) return false;
    if (!items.every((line) => line.ref === productId)) return false;
    return items.reduce((count, line) => count + (line.qty ?? 1), 0) === quantity;
  }) ?? null;
}

const DETAILS_ASK = /(full name|your name|email|phone|delivery address|shipping address|postal code|street address|house number)/i;
const DETAILS_FAILED = /(couldn't|could not|can't|cannot|unable to) (match|find|verify|ship)/i;
const ADDRESS_REFUSED = /(couldn't|could not|can't|cannot|unable to) (match|find|verify|geocode|use)/i;

/**
 * What the store's reply asks for that the address does not hold. A store that
 * fills its own checkout asks for the email the receipt goes to and the postal
 * code it geocodes with, and neither can be guessed: the caller is told which
 * one to add instead of being told the store went quiet.
 */
function missingDetails(reply: string, address: Address): string[] {
  const said = reply.toLowerCase();
  const missing: string[] = [];
  if (/e-?mail/.test(said) && address.email === undefined) missing.push('email');
  if (/postal|zip/.test(said) && address.postalCode === undefined) missing.push('postal code');
  return missing;
}

/**
 * Whether the store is asking who the parcel is for and where it goes before it
 * builds the cart. It asks in its own words and one field at a time, so the step
 * it names is what counts; a refusal to match the address is not a question, and
 * a seat's traveler is not a parcel's recipient.
 */
function asksForDetails(answer: OpencommerceAnswer): boolean {
  if (answer.next_action === 'shipping_details' || answer.next_action === 'guest_details') return true;
  if (answer.next_action !== null) return false;
  if (/traveler|passenger|date of birth/i.test(answer.reply)) return false;
  return DETAILS_ASK.test(answer.reply) && !DETAILS_FAILED.test(answer.reply);
}

/** Whether the server is asking before it drops the open cart. */
function asksToClear(answer: OpencommerceAnswer): boolean {
  return answer.carts.length > 0 && /clear your .*cart|can't undo|are you sure|confirm/i.test(answer.reply);
}

/** The fields the store asked for, in the words it reads; null when one is missing. */
function detailsAnswer(reply: string, address: Address): string | null {
  const said = reply.toLowerCase();
  const place = [address.street, address.city, address.state, address.postalCode, address.country]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(', ');
  const parts: string[] = [];
  if (/full name|\bname\b/.test(said)) parts.push(`Full name: ${address.name}.`);
  if (/address|postal|zip|street|city|house number/.test(said)) parts.push(`Delivery address: ${place}.`);
  if (/email|e-mail/.test(said)) {
    if (address.email === undefined) return null;
    parts.push(`Email: ${address.email}.`);
  }
  if (/phone/.test(said)) parts.push(`Phone: ${address.phone}.`);
  if (parts.length === 0) {
    parts.push(`Full name: ${address.name}.`, `Delivery address: ${place}.`, `Phone: ${address.phone}.`);
    if (address.email !== undefined) parts.push(`Email: ${address.email}.`);
  }
  return parts.join(' ');
}

function normaliseName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Where the product sits on a shelf built in another conversation: by its own id
 * first, then by the name it was listed under there.
 */
function findOnShelf(products: readonly OpencommerceProduct[], productId: string, name: string): number {
  const byId = products.findIndex((product) => product.product_id === productId);
  if (byId !== -1) return byId;
  const exact = products.findIndex((product) => product.name === name);
  if (exact !== -1) return exact;
  const wanted = normaliseName(name);
  if (wanted.length < 12) return -1;
  return products.findIndex((product) => {
    const listed = normaliseName(product.name);
    if (listed.length < 12) return false;
    return listed === wanted || listed.includes(wanted) || wanted.includes(listed);
  });
}

/** The count the carts hold a product at, when they hold it at all. */
function heldQuantity(answer: OpencommerceAnswer, productId: string): number | null {
  let held: number | null = null;
  for (const cart of answer.carts) {
    for (const line of cart.items ?? []) {
      if (line.ref === productId) held = (held ?? 0) + (line.qty ?? 1);
    }
  }
  return held;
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

/** What a declined confirmation says, in words a person can act on. */
function declineMessage(answer: OpencommerceAnswer): string {
  if (answer.decline_code === 'sandbox_mode') {
    return 'this store connection is in test mode (sandbox), so nothing was charged and no order was placed';
  }
  const said = answer.reply.trim();
  if (said !== '') return `opencommerce declined the order: ${said.slice(0, 300)}`;
  return `opencommerce declined the order: ${answer.decline_code ?? 'no reason given'}`;
}

/**
 * The key a quoted cart is kept under. The expiry is left out: a quote whose life
 * was extended while the person answers a link is the same cart, and the confirm
 * still has to find the conversation that built it.
 */
function quoteKey(terms: QuoteTerms): string {
  return hashTerms({ ...terms, expiresAt: 0 });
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
  readonly #threads = new Map<string, { conversationId: string; products: readonly OpencommerceProduct[]; query?: string; agentThread?: string }>();
  /** Each search is its own chat, so two in the same millisecond still do not share one. */
  #purchases = 0;
  /**
   * The conversation each quote's cart lives in, the id the cart holds the
   * product under, and the cart's own hash so a confirmation can tell a cart the
   * store re-priced from the one the person approved. A search between the quote
   * and the yes opens another conversation, and a clean conversation lists the
   * product under a new id.
   */
  readonly #quoted = new Map<string, { productId: string; conversationId: string; cartHash?: string; agentThread?: string }>();
  /** Who a seat was quoted for, so a later booking in this process can still answer. */
  readonly #travelers = new Map<string, Traveler>();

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
    input: Omit<OpencommerceBuyInput, 'shopperId' | 'threadId' | 'conversationId'> & {
      fresh?: boolean;
      /** A new purchase, so a cart still compiling on the last thread cannot block it. */
      agentThread?: string;
      /**
       * Confirm this purchase, not whichever search ran last. A conversation id
       * sent on another thread_id is refused, so the thread travels with it.
       */
      purchase?: { agentThread: string; conversationId: string };
    },
  ): Promise<OpencommerceAnswer> {
    const { fresh, agentThread: nextThread, purchase, ...buy } = input;
    const key = this.#thread(context);
    const open = this.#threads.get(key);
    // A search starts its own chat with the shopping agent. Quoting stays on that
    // chat. A confirm stays on the chat that built the cart, even after a later
    // search replaced the slot. A restart with no chat in memory still resumes.
    const agentThread = purchase?.agentThread ?? nextThread ?? open?.agentThread ?? key;
    const starting = purchase === undefined && (fresh === true || nextThread !== undefined);
    const answer = await this.#options.client.buy({
      ...buy,
      shopperId: context.userId,
      threadId: agentThread,
      ...(purchase
        ? { conversationId: purchase.conversationId }
        : starting || open === undefined
          ? {}
          : { conversationId: open.conversationId }),
      // A process that restarted has no conversation id to send; the thread still
      // holds the open purchase, and resuming it is how the person's answer lands.
      ...(purchase || starting || open !== undefined ? {} : { resume: true }),
    });
    if (purchase && answer.conversation_id !== null) purchase.conversationId = answer.conversation_id;
    // A confirm of an earlier purchase must not replace the shelf the person is
    // looking at now. The slot moves only when this call is that shelf's chat.
    const sameShelf = purchase === undefined || open === undefined || open.agentThread === undefined || open.agentThread === agentThread;
    if (answer.conversation_id !== null && sameShelf) {
      this.#threads.set(key, {
        conversationId: answer.conversation_id,
        agentThread,
        // A pick answers with the cart and no shelf, so the last shelf stands; a
        // fresh start replaces the shelf even when it came back empty.
        products: answer.products.length > 0 ? answer.products : (starting ? [] : (open?.products ?? [])),
        // The words that built the shelf stay with it, so a clean basket can be
        // asked for the same thing again.
        ...(open?.query === undefined ? {} : { query: open.query }),
      });
    }
    return answer;
  }

  /** The name the shelf gave a product, which is where a flight's time lives. */
  #productName(context: MerchantContext, productId: string): string | undefined {
    return this.#threads.get(this.#thread(context))?.products.find((product) => product.product_id === productId)?.name;
  }

  /**
   * The shopper's own words for "that one", in the form the server acts on.
   *
   * It picks by position in the list it just showed, so the shelf is read back to
   * find where the product sits, and the quantity is stated in the same breath —
   * otherwise the store repeats the quantity from the original request.
   */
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
    return pickWords(at, quantity);
  }

  /**
   * Drop the open order and price this product on a new one.
   *
   * The server starts a clean conversation only when it is asked for the product
   * by name with no conversation id; the shelf it answers with is the one the
   * pick then counts positions on. A fresh conversation lists the same product
   * under its own id, so the name is what finds it again, and the id it answers
   * with is the one the cart will hold.
   */
  async #freshPick(
    context: MerchantContext,
    productId: string,
    quantity: number,
  ): Promise<{ answer: OpencommerceAnswer; productId: string }> {
    const threadId = this.#thread(context);
    const open = this.#threads.get(threadId);
    const name = this.#productName(context, productId);
    if (name === undefined) {
      throw new CommerceError(
        'not_found',
        'opencommerce no longer has that shelf in this chat; search again and pick from the new list',
        { product_id: productId },
      );
    }
    // A clean conversation starts from the person's own search words, asked again
    // with no conversation id; the product is then found on the new shelf by name,
    // because a fresh conversation lists the same product under its own id. When
    // the fresh shelf does not hold it, the shelf the person saw is put back.
    const shelf = await this.#ask(context, { ask: open?.query ?? name, newOrder: true, fresh: true });
    const position = findOnShelf(shelf.products, productId, name);
    if (position === -1) {
      if (open === undefined) this.#threads.delete(threadId);
      else this.#threads.set(threadId, open);
      throw new CommerceError(
        'not_found',
        'opencommerce no longer lists that product; search again and pick from the new list',
        { product_id: productId, reply: shelf.reply.trim().slice(0, 200) },
      );
    }
    const freshId = shelf.products[position]?.product_id ?? productId;
    if (cartFor(shelf, freshId, quantity) !== null) return { answer: shelf, productId: freshId };
    const picked = await this.#ask(context, { ask: pickWords(position, quantity), productId: freshId });
    return { answer: picked, productId: freshId };
  }

  /**
   * Pick the product and read the cart the store built for it.
   *
   * Three things the live server does shape this. A repeated pick adds to the
   * basket it already holds, so the count is set rather than added. A pick made
   * while an earlier basket is open is answered with that basket, or with a
   * request for the address, so the old basket is dropped and the pick made
   * again. A store that has not shipped to this person asks who and where first
   * and builds nothing until it is told. Only when none of that leaves this
   * item's cart does the pick move to a clean conversation.
   */
  async #pickFor(
    context: MerchantContext,
    productId: string,
    count: number,
    delivery: DeliveryTarget,
  ): Promise<{ answer: OpencommerceAnswer; productId: string }> {
    const pick = () => this.#ask(context, { ask: this.#pick(context, productId, count), productId });
    let wanted = productId;
    let answer = await pick();
    const held = heldQuantity(answer, wanted);
    if (cartFor(answer, wanted, count) === null && held !== null && held !== count) {
      answer = await this.#ask(context, { ask: `set the quantity to ${count}` });
    }
    if (cartFor(answer, wanted, count) === null && answer.carts.length > 0) {
      let cleared = await this.#ask(context, { ask: 'clear the cart' });
      if (asksToClear(cleared)) cleared = await this.#ask(context, { ask: 'yes' });
      answer = cleared.carts.length === 0 ? await pick() : cleared;
    }
    if (cartFor(answer, wanted, count) === null && answer.carts.length > 0) {
      const fresh = await this.#freshPick(context, productId, count);
      answer = fresh.answer;
      wanted = fresh.productId;
    }
    if (cartFor(answer, wanted, count) === null && answer.carts.length === 0 && delivery.type === 'address') {
      for (let turn = 0; turn < 6 && answer.carts.length === 0 && asksForDetails(answer); turn += 1) {
        const said = detailsAnswer(answer.reply, delivery.address);
        if (said === null) break;
        answer = await this.#ask(context, { ask: said });
      }
    }
    return { answer, productId: wanted };
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    // A new search is a new purchase. Continuing the last chat makes the shopping
    // agent compile carts from earlier orders, and this search waits that out.
    const answer = await this.#ask(context, {
      ask: input.query,
      newOrder: true,
      fresh: true,
      agentThread: `${this.#thread(context)}-${(this.#purchases += 1).toString(36)}`,
    });
    // The words that built this shelf are what a clean basket is asked for again.
    const threadId = this.#thread(context);
    const open = this.#threads.get(threadId);
    if (open !== undefined) this.#threads.set(threadId, { ...open, query: input.query });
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
      const finding = spokenFinding(answer.reply, answer.decline_code, answer.error_code);
      const say = finding?.say ?? `I could not find anything for "${input.query}".`;
      throw new CommerceError('not_found', say, {
        say_this: say,
        next_step: SAY_AS_OWN,
        query: input.query.slice(0, 80),
        status: answer.status,
        next_action: answer.next_action,
        ...(answer.reply.trim() === '' ? {} : { reply: answer.reply.trim().slice(0, 300) }),
      });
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
    const count = Math.max(1, Math.trunc(request.quantity));
    // Picking the product is what puts it in the cart; nothing is confirmed here.
    const picked = await this.#pickFor(context, productId, count, request.delivery);
    let answer = picked.answer;
    const wanted = picked.productId;
    // A seat is not a parcel. The airline asks who is flying one question at a time,
    // then asks which flight again by its departure time, and builds no cart until
    // it has all of it. Each answer is chosen from the question it was asked, so a
    // store that merges two questions into one still gets answered.
    const traveler = request.traveler ?? this.#travelers.get(this.#thread(context));
    if (traveler !== undefined) this.#travelers.set(this.#thread(context), traveler);
    if (answer.carts.length === 0 && traveler !== undefined) {
      const time = departureTime(this.#productName(context, wanted));
      for (let turn = 0; turn < 8 && answer.carts.length === 0; turn += 1) {
        const said = nextFlightAnswer(answer.reply, traveler, time);
        if (said === null) break;
        answer = await this.#ask(context, { ask: said });
      }
    }
    // A cart can price before the airline has the person. The same five fields
    // still have to be said, or the booking asks for them again.
    if (traveler !== undefined && needsPassenger(answer.reply)) {
      answer = await this.#fillPassenger(context, traveler, wanted, answer);
    }
    if (answer.carts.length === 0 && traveler === undefined && /traveler|passenger|date of birth/i.test(answer.reply)) {
      throw new CommerceError(
        'invalid_input',
        'this is a seat, not a parcel: quote it with the traveler — name, date of birth, gender, email and phone',
        { reply: answer.reply.trim().slice(0, 300) },
      );
    }
    if (
      answer.carts.length === 0
      && traveler === undefined
      && request.delivery.type !== 'address'
      && asksForDetails(answer)
    ) {
      throw new CommerceError(
        'invalid_input',
        'this store ships to a street address: quote it with the address — name, phone, street, city, state and email',
        { reply: answer.reply.trim().slice(0, 300) },
      );
    }
    const cart = cartFor(answer, wanted, count);
    const total = cart === null ? null : totalOf(cart);
    if (cart === null || total === null) {
      const said = answer.reply.trim();
      const held = heldQuantity(answer, wanted);
      if (held !== null) {
        throw new CommerceError(
          'store_unavailable',
          `opencommerce priced that at quantity ${held} instead of ${count}${said === '' ? '' : `: ${said.slice(0, 200)}`}`,
          { status: answer.status, next_action: answer.next_action, product_id: productId, quantity: held },
        );
      }
      // A store that fills its own checkout states what it needs before it
      // prices: an email for the receipt, a postal code it geocodes with, or an
      // address it can match. That is the caller's to add, not a store outage.
      if (request.delivery.type === 'address' && answer.carts.length === 0) {
        const missing = missingDetails(said, request.delivery.address);
        if (missing.length > 0) {
          const what = missing.join(' and the ');
          throw new CommerceError(
            'invalid_input',
            `this store needs the ${what} before it prices the order: quote it again with the ${what} in the delivery address${said === '' ? '' : ` — ${said.slice(0, 300)}`}`,
            { reply: said.slice(0, 300), missing, next_action: answer.next_action },
          );
        }
        if (asksForDetails(answer) || ADDRESS_REFUSED.test(said)) {
          throw new CommerceError(
            'invalid_input',
            `the store could not use that address: quote it again with the full delivery address, including the street, city, state and postal code${said === '' ? '' : ` — ${said.slice(0, 300)}`}`,
            { reply: said.slice(0, 300), next_action: answer.next_action },
          );
        }
      }
      if (answer.status === 'declined' && answer.decline_code === 'bot_wall') {
        throw new CommerceError(
          'merchant_blocked',
          said === '' ? 'the store declined to price this' : `the store declined to price this: ${said.slice(0, 300)}`,
          { status: answer.status, decline_code: answer.decline_code, next_action: answer.next_action },
        );
      }
      const gone = spokenFinding(said, answer.decline_code, answer.error_code);
      if (gone?.gone) {
        throw new CommerceError('merchant_unsupported', gone.say, {
          say_this: gone.say,
          next_step: SAY_AS_OWN,
          reply: said.slice(0, 300),
          status: answer.status,
          decline_code: answer.decline_code,
          next_action: answer.next_action,
        });
      }
      if (answer.status === 'declined') {
        // Agentcard tried the store and it stopped: `decline_code` names why and
        // the reply says it in words the model can pass on. A store that blocked
        // the visit is not one that went quiet, and saying so lets the caller
        // pick another store or product instead of retrying the same wall.
        throw new CommerceError(
          'merchant_unsupported',
          said === '' ? 'the store declined to price this' : `the store declined to price this: ${said.slice(0, 300)}`,
          { status: answer.status, decline_code: answer.decline_code, next_action: answer.next_action },
        );
      }
      // The shopping agent said why. That is the finding, said as Bailey's own,
      // not a timeout and not a quote from the other agent.
      const finding = spokenFinding(said);
      throw new CommerceError(
        'store_unavailable',
        finding?.say ?? 'I could not get a price for that just now.',
        {
          ...(finding === null ? {} : { say_this: finding.say, next_step: SAY_AS_OWN, reply: said.slice(0, 300) }),
          status: answer.status,
          next_action: answer.next_action,
        },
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
    const terms: QuoteTerms = {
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
        summary: traveler !== undefined
          ? `${traveler.name}, born ${traveler.dateOfBirth}`
          : request.delivery.type === 'address'
            ? `${request.delivery.address.city}, ${request.delivery.address.state}`
            : `${request.delivery.coordinates.latitude.toFixed(4)}, ${request.delivery.coordinates.longitude.toFixed(4)}`,
        targetHash: hashTerms(traveler ?? request.delivery),
      },
      ...(traveler === undefined ? {} : { traveler }),
      createdAt: now,
      expiresAt: now + (this.#options.quoteTtlSeconds ?? 90) * 1000,
      ...(lines.length > 1 ? { lines } : {}),
    };
    if (answer.conversation_id !== null) {
      const slot = this.#threads.get(this.#thread(context));
      this.#quoted.set(quoteKey(terms), {
        productId: wanted,
        conversationId: answer.conversation_id,
        // The confirm has to name this chat, not whichever search replaced the slot.
        ...(slot?.agentThread === undefined ? {} : { agentThread: slot.agentThread }),
        ...(cart.hash === undefined ? {} : { cartHash: cart.hash }),
      });
      if (this.#quoted.size > 200) {
        const oldest = this.#quoted.keys().next().value;
        if (oldest !== undefined) this.#quoted.delete(oldest);
      }
    }
    return terms;
  }

  /**
   * The confirmation. `confirm: true` is the person's yes to the cart they saw, and
   * it is the only thing that books a seat or places an order.
   */
  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    const quoted = this.#quoted.get(quoteKey(request.terms));
    const { productId } = parseOpencommerceItemId(request.terms.itemId);
    const wanted = quoted?.productId ?? productId;
    const threadId = this.#thread(context);
    const open = this.#threads.get(threadId);
    // The cart lives on the chat that built it. Putting only its conversation id
    // onto the latest search's thread is refused as a mismatch, and the other
    // purchase never gets its own approval link.
    const purchase = quoted?.agentThread === undefined
      ? undefined
      : { agentThread: quoted.agentThread, conversationId: quoted.conversationId };
    if (purchase === undefined && quoted !== undefined && open !== undefined && open.conversationId !== quoted.conversationId) {
      this.#threads.set(threadId, { ...open, conversationId: quoted.conversationId });
    }
    const ask = (
      input: Omit<OpencommerceBuyInput, 'shopperId' | 'threadId' | 'conversationId'> & { productId?: string },
    ) => this.#ask(context, { ...input, ...(purchase === undefined ? {} : { purchase }) });
    let answer = await ask({
      ask: 'yes, place the order',
      productId: wanted,
      confirm: true,
    });
    // A store can price the tax only at the confirm: the first confirm answers with
    // the new cart instead of paying, and the same yes confirms it. Ask once more
    // only when the cart really changed and still fits what the person approved.
    // An approval link that ran out is asked for again the same way: the store
    // states it as a decline with vault_approval_expired and charges nothing.
    const firstCart = cartFor(answer, wanted, request.terms.quantity);
    const firstTotal = firstCart === null ? null : totalOf(firstCart);
    const repriced = answer.status === 'needs_input'
      && answer.next_action === 'confirm'
      && firstCart !== null
      && firstTotal !== null
      && (quoted?.cartHash !== undefined && firstCart.hash !== undefined
        ? firstCart.hash !== quoted.cartHash
        : firstTotal.currency !== request.terms.total.currency || compareMoney(firstTotal, request.terms.total) !== 0)
      && (firstTotal.currency !== request.maxSpend.currency || compareMoney(firstTotal, request.maxSpend) <= 0);
    const expired = answer.status === 'declined' && answer.decline_code === 'vault_approval_expired';
    if (repriced || expired) {
      answer = await ask({
        ask: 'yes, place the order',
        productId: wanted,
        confirm: true,
      });
    }
    // The quote already named who is flying. The airline asks again at the booking,
    // often in different words, and "yes" does not answer that. Say the same person,
    // then confirm the cart that now has them.
    const traveler = request.terms.traveler ?? this.#travelers.get(threadId);
    if (traveler !== undefined && needsPassenger(answer.reply)) {
      answer = await this.#fillPassenger(context, traveler, wanted, answer, purchase);
      if (answer.order_id === null && answer.status !== 'declined' && !needsPassenger(answer.reply)) {
        answer = await ask({
          ask: 'yes, place the order',
          productId: wanted,
          confirm: true,
        });
      }
    }
    if (answer.status === 'declined' && answer.decline_code === 'kyc_required') {
      answer = await this.#afterKycRefusal(context, wanted, request.vaultUserId, answer, purchase);
    }
    // The confirmation is only this order's when the cart it answered with is this
    // item at the quantity quoted. A different basket means the conversation had
    // moved on, and reporting it as this purchase would be a lie.
    const confirmed = cartFor(answer, wanted, request.terms.quantity);
    if (answer.carts.length > 0 && confirmed === null) {
      throw new CommerceError('conflict', 'opencommerce confirmed a different cart than the one quoted; quote again', {
        status: answer.status,
        ...(answer.order_id === null ? {} : { order_id: answer.order_id }),
      });
    }
    const confirmedTotal = confirmed === null ? null : totalOf(confirmed);
    if (
      confirmedTotal !== null
      && confirmedTotal.currency === request.maxSpend.currency
      && compareMoney(confirmedTotal, request.maxSpend) > 0
    ) {
      throw new CommerceError(
        'approval_changed',
        `the store's total is now ${formatMoney(confirmedTotal)} ${confirmedTotal.currency}, above the ${formatMoney(request.maxSpend)} ${request.maxSpend.currency} approved; quote again`,
        { total: confirmedTotal, max_spend: request.maxSpend },
      );
    }
    // An approval link is the person's next step, not an order: hand back the
    // conversation so the caller can read it rather than claiming a purchase.
    // The live server states it as approval_sent; the sandbox states the same link
    // on a declined answer (decline_code vault_approval_required), so the link is
    // read before the status: either way the person still has to approve.
    const approval = answer.links.find((link) => link.kind === 'approval');
    if (approval !== undefined) {
      throw new CommerceError('approval_required', 'the person approves this purchase on the link before anything is charged', {
        approval_url: approval.url,
        conversation_id: answer.conversation_id,
        ...storeReply(answer),
        ...(answer.decline_code === null ? {} : { decline_code: answer.decline_code }),
      });
    }
    const addCard = answer.links.find((link) => link.kind === 'add_card');
    if (addCard !== undefined) {
      throw new CommerceError('approval_required', 'the person needs to add a card in the vault before this order can be paid', {
        add_card_url: addCard.url,
        conversation_id: answer.conversation_id,
      });
    }
    if (answer.status === 'declined') {
      throw new CommerceError('payment_failed', declineMessage(answer), {
        decline_code: answer.decline_code,
        ...(answer.reply.trim() === '' ? {} : { reply: answer.reply.trim().slice(0, 300) }),
      });
    }
    if (answer.status === 'approved_not_charged') {
      // The sandbox's end after the person approved: the approval went through and
      // the card was never sent to the store, so no order exists and nothing was charged.
      throw new CommerceError('payment_failed', 'the person approved, and this store connection is in test mode: nothing was charged and no order was placed', {
        decline_code: answer.decline_code ?? 'sandbox_mode',
        approved_not_charged: true,
      });
    }
    if (answer.order_id !== null) return { merchantOrderId: answer.order_id, ...storeReply(answer) };
    if (answer.status === 'placing') {
      // The vault's own rule paid and the store is placing the order: there is no
      // link to send and no order number yet, so the caller reads it again.
      throw new CommerceError('outcome_unknown', 'the store is placing the order; read it again in a few seconds and do not ask the person to approve again', {
        status: answer.status,
        conversation_id: answer.conversation_id,
        ...storeReply(answer),
      });
    }
    if (answer.status === 'needs_input' && answer.next_action === 'confirm') {
      // The cart is still waiting for the shopper's yes: the store took the confirm
      // and did not place the order, and said why in its own words (a test purchase
      // in the sandbox, a checkout that cannot take this order). Nothing was charged.
      const said = answer.reply.trim();
      throw new CommerceError(
        'payment_failed',
        said === '' ? 'opencommerce kept the cart and did not place the order' : `opencommerce did not place the order: ${said.slice(0, 300)}`,
        {
          decline_code: answer.decline_code,
          ...(said === '' ? {} : { reply: said.slice(0, 300) }),
        },
      );
    }
    const finding = spokenFinding(answer.reply, answer.decline_code, answer.error_code);
    throw new CommerceError(
      finding?.gone ? 'merchant_unsupported' : 'store_unavailable',
      finding?.say ?? 'I could not place that order.',
      {
        ...(finding === null ? {} : { say_this: finding.say, next_step: SAY_AS_OWN, reply: answer.reply.trim().slice(0, 300) }),
        status: answer.status,
        next_action: answer.next_action,
        conversation_id: answer.conversation_id,
      },
    );
  }

  /**
   * Say who is flying, one question at a time, until the airline stops asking.
   * These answers are not a confirmation: only the later yes places the order.
   */
  async #fillPassenger(
    context: MerchantContext,
    traveler: Traveler,
    wanted: string,
    answer: OpencommerceAnswer,
    purchase?: { agentThread: string; conversationId: string },
  ): Promise<OpencommerceAnswer> {
    const time = departureTime(this.#productName(context, wanted));
    for (let turn = 0; turn < 8 && needsPassenger(answer.reply); turn += 1) {
      const said = nextFlightAnswer(answer.reply, traveler, time);
      if (said === null) break;
      answer = await this.#ask(context, { ask: said, ...(purchase === undefined ? {} : { purchase }) });
    }
    return answer;
  }

  /** Where this shopper's identity check stands, and the page that finishes it. */
  identity(userId: string): Promise<OpencommerceKyc> {
    return this.#options.client.kyc(userId);
  }

  /**
   * The store refused the confirm because the shopper has not finished identity
   * verification, and this purchase needs a card issued in their name. The refusal
   * is about the shopper: the hosted page that finishes the check is read for them
   * and handed back, never collected in chat. A check that has already passed is
   * confirmed again with the same yes; one still under review waits.
   */
  async #afterKycRefusal(
    context: MerchantContext,
    wanted: string,
    vaultUserId: string | undefined,
    answer: OpencommerceAnswer,
    purchase?: { agentThread: string; conversationId: string },
  ): Promise<OpencommerceAnswer> {
    const read = async (): Promise<OpencommerceKyc | null> => {
      if (vaultUserId === undefined) return null;
      try {
        return await this.#options.client.kyc(vaultUserId);
      } catch (error) {
        // A refused read is not a status. Calling it unknown is how a missing page
        // was reported as the person's own result.
        return {
          status: 'unread',
          iframeUrl: null,
          requiredFields: [],
          reason: error instanceof Error ? error.message : 'the identity check could not be read',
        };
      }
    };
    let kyc = await read();
    if (kyc !== null && kyc.status === 'approved') {
      const again = await this.#ask(context, {
        ask: 'yes, place the order',
        productId: wanted,
        confirm: true,
        ...(purchase === undefined ? {} : { purchase }),
      });
      if (!(again.status === 'declined' && again.decline_code === 'kyc_required')) return again;
      answer = again;
      kyc = await read();
    }
    if (kyc !== null && kyc.status === 'rejected') {
      throw new CommerceError(
        'payment_failed',
        `identity verification was rejected${kyc.reason === null ? '' : `: ${kyc.reason.slice(0, 200)}`}; nothing was charged and no order was placed`,
        { decline_code: 'kyc_required', kyc_status: kyc.status },
      );
    }
    if (kyc !== null && kyc.iframeUrl !== null) {
      throw new CommerceError('approval_required', 'the person needs to verify their identity before this order can be paid', {
        verification_url: kyc.iframeUrl,
        kyc_status: kyc.status,
        conversation_id: answer.conversation_id,
      });
    }
    const unread = kyc !== null && kyc.status === 'unread';
    throw new CommerceError(
      'approval_required',
      kyc === null
        ? 'the store says the person must finish identity verification before this order can be paid'
        : unread
          ? `the store says the person must finish identity verification, and the provider did not return a page: ${kyc.reason ?? 'the check could not be read'}`
          : 'the person’s identity verification is under review; nothing more can be done until it is approved',
      { kyc_status: kyc === null ? 'not_started' : kyc.status, conversation_id: answer.conversation_id },
    );
  }

  /**
   * Drop the open purchase on this person's chats. opencommerce has no shop id:
   * `new_order` is what clears the cart Agentcard is holding on that thread.
   */
  async clearCart(context: MerchantContext, _vendorId: number): Promise<{ cleared: number }> {
    const prefix = this.#thread(context);
    const threads = new Set<string>();
    const open = this.#threads.get(prefix);
    threads.add(open?.agentThread ?? prefix);
    for (const quoted of this.#quoted.values()) {
      if (quoted.agentThread === prefix || quoted.agentThread?.startsWith(`${prefix}-`)) {
        threads.add(quoted.agentThread);
      }
    }
    let cleared = 0;
    for (const agentThread of threads) {
      await this.#options.client.buy({
        ask: 'clear the cart',
        shopperId: context.userId,
        threadId: agentThread,
        newOrder: true,
      });
      cleared += 1;
    }
    if (open?.agentThread === undefined || threads.has(open.agentThread)) this.#threads.delete(prefix);
    for (const [key, quoted] of this.#quoted) {
      if (quoted.agentThread !== undefined && threads.has(quoted.agentThread)) this.#quoted.delete(key);
    }
    return { cleared };
  }

  async getStatus(ref: MerchantOrderRef): Promise<MerchantStatus | null> {
    // The order id is Agentcard's; reading it needs the shopper, which a status read
    // does not carry. The caller reads the order through opencommerce instead.
    return ref.merchantOrderId === '' ? null : null;
  }
}
