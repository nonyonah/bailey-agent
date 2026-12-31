/**
 * The merchant adapter contract. One small module per store; the platform never
 * learns a store's markup. Adapters are the only code that talks to a merchant.
 */
import type { Money } from './money.ts';
import type { CardConsent } from './consent.ts';
import type { OrderStatus } from './order.ts';

export type OrderMode = 'handoff' | 'browser';

export interface Address {
  readonly name: string;
  readonly phone: string;
  readonly street: string;
  readonly city: string;
  readonly state: string;
  readonly landmark?: string;
  /** Where a store that emails the receipt or asks before it ships reaches them. */
  readonly email?: string;
  readonly postalCode?: string;
  /** ISO 3166-1 alpha-2, in capitals. */
  readonly country?: string;
}

export interface Coordinates {
  readonly latitude: number;
  readonly longitude: number;
}

export type DeliveryTarget =
  | { readonly type: 'address'; readonly address: Address }
  | { readonly type: 'coordinates'; readonly coordinates: Coordinates };

/** Who a run is for. A browser-backed adapter needs this; a feed-backed one may ignore it. */
export interface MerchantContext {
  readonly userId: string;
  readonly city: string;
  readonly device: 'desktop' | 'mobile';
  readonly coordinates?: Coordinates;
  /** ISO 3166-1 alpha-2 country code, when the person's location is known. */
  readonly country?: string;
  /** The currency the person spends in, when known (for example NGN). */
  readonly currency?: string;
  /** Their street and area, when they gave one. */
  readonly address?: string;
  /**
   * The reference the caller named this person by, before it was hashed.
   *
   * Only ever used to name a lookup in a refusal, so a connection filed under a
   * different reference is diagnosable instead of silent. It is the caller's own
   * text and is never stored.
   */
  readonly userRef?: string | null;
}

export interface SearchInput {
  readonly query: string;
  readonly category?: string;
  readonly limit: number;
  /** Where to deliver, when the store prices against a street rather than a city. */
  readonly address?: string;
  /** A flight's origin, as the person said it. Absent means the adapter must ask. */
  readonly origin?: string;
  /** A flight's destination, as the person said it. Absent means the adapter must ask. */
  readonly destination?: string;
  /** Departure date as YYYY-MM-DD. Absent means the adapter must ask. */
  readonly departureDate?: string;
  /** How many adults are flying, or how many hotel guests. Absent means the adapter must ask. */
  readonly adults?: number;
  /** Hotel check-in as YYYY-MM-DD. Absent means the adapter must ask. */
  readonly checkIn?: string;
  /** Hotel check-out as YYYY-MM-DD. Absent means the adapter must ask. */
  readonly checkOut?: string;
}

export interface SearchItem {
  readonly id: string;
  readonly merchant: string;
  readonly title: string;
  readonly price: Money;
  readonly image: string;
  readonly url: string;
}

export interface SearchResult {
  readonly items: readonly SearchItem[];
  /** True only when the adapter served a cached result inside its window. */
  readonly cached: boolean;
  /** A sentence the agent must show, when the items are choices rather than prices. */
  readonly note?: string;
}

export interface Variant {
  readonly id: string;
  readonly title: string;
  readonly price: Money;
  readonly available: boolean;
}

export interface AddOn {
  readonly id: string;
  readonly title: string;
  readonly price: Money;
}

export interface ItemDetail {
  readonly id: string;
  readonly merchant: string;
  readonly title: string;
  readonly price: Money;
  readonly image: string;
  readonly url: string;
  readonly variants: readonly Variant[];
  readonly addOns: readonly AddOn[];
}

export interface QuoteLine {
  readonly itemId: string;
  readonly title: string;
  readonly quantity: number;
  readonly unitPrice: Money;
}

/**
 * Who a seat is for.
 *
 * A shop that ships needs an address; an airline needs the person on the ticket,
 * and will not build a cart until it has all five of these. It is the same
 * information a person types into an airline's own site.
 */
export interface Traveler {
  readonly name: string;
  /** ISO date, as it appears on their ID: 1990-05-12. */
  readonly dateOfBirth: string;
  readonly gender: 'm' | 'f';
  readonly email: string;
  readonly phone: string;
}

export interface QuoteRequest {
  readonly itemId: string;
  readonly quantity: number;
  /**
   * A basket instead of one item: every line has to come from the same shop,
   * because the store's cart is one shop's cart.
   */
  readonly items?: readonly { readonly itemId: string; readonly quantity: number }[];
  /**
   * Where it goes. A seat on a flight is not delivered, so a flight passes the
   * person's own address for the record and carries a traveler for the booking.
   */
  readonly delivery: DeliveryTarget;
  /** Who is flying, on the stores that sell seats. */
  readonly traveler?: Traveler;
  /**
   * Text the person typed for a guest checkout: name, email, phone.
   * Absent means the adapter must ask. Never filled from a guess.
   */
  readonly guest?: {
    readonly name: string;
    readonly email: string;
    readonly phone: string;
    /** A cinema form has two name boxes. Absent means ask, not split a full name. */
    readonly firstName?: string;
    readonly lastName?: string;
  };
  /**
   * The showing they picked. Absent means the adapter must ask which film,
   * date, time and how many tickets. Ticket type and snack are asked too:
   * a snack of "none" is an answer, a blank is not.
   */
  readonly showing?: {
    readonly film: string;
    readonly date: string;
    readonly time: string;
    readonly tickets: number;
    readonly ticketType?: string;
    /**
     * More than one ticket type. Each quantity is how many of that type.
     * The quantities must add up to `tickets`. Absent means one type, `ticketType`, for all of them.
     */
    readonly ticketLines?: readonly { readonly type: string; readonly quantity: number }[];
    readonly snack?: string;
    /** More than one snack, each with its own quantity. Absent means the single `snack`, or none. */
    readonly snacks?: readonly { readonly name: string; readonly quantity: number }[];
  };
  /**
   * A note they asked the hotel to keep, such as a late arrival. "none" is an
   * answer. A blank means it has not been asked.
   */
  readonly requests?: string;
  readonly mode: OrderMode;
  /**
   * Optional: which of the store's own payment options the person wants. A store
   * that offers several states them back in the quote; one that offers none of this
   * refuses rather than quietly choosing another.
   */
  readonly paymentMethod?: string;
  /**
   * Optional: answers to the store's own checkout questions, by the field key the
   * store asked for. A store that asks for something the delivery and guest details
   * do not carry names the fields it needs; the person answers, and the quote is
   * asked again with them here.
   */
  readonly answers?: Readonly<Record<string, string>>;
  /**
   * Optional: the checkout run a pending quote named. Passing it back keeps
   * reading that same run instead of starting a new one.
   */
  readonly runId?: string;
}

export interface QuoteFees {
  readonly delivery: Money;
  readonly service: Money;
  readonly other: readonly Money[];
}

/**
 * The cinema booking the person confirmed: the branch, the showing and the guest.
 *
 * The order is created from these, so the adapter never has to guess them back
 * from a title. The ticket names are the ones the cinema's own page listed.
 */
export interface CinemaBooking {
  readonly branchId: string;
  /** The cinema's own showtime id, when its schedule stated one. */
  readonly showtimeId?: string;
  /** The cinema's own performance code, when its schedule stated one instead. */
  readonly perfcode?: string;
  /** The cinema's own booking page, when its schedule stated one. */
  readonly bookUrl?: string;
  readonly film: string;
  readonly date: string;
  readonly time: string;
  readonly tickets: readonly { readonly name: string; readonly quantity: number }[];
  readonly snacks: readonly { readonly name: string; readonly quantity: number }[];
  readonly guest: {
    readonly firstName: string;
    readonly lastName: string;
    readonly email: string;
    readonly phone: string;
  };
}

/**
 * Everything a person decides on. Built by code from the merchant's own page,
 * never composed by a model, and hashed into the approval the human signs.
 */
export interface QuoteTerms {
  readonly merchant: string;
  readonly itemId: string;
  readonly title: string;
  readonly quantity: number;
  readonly unitPrice: Money;
  readonly subtotal: Money;
  readonly fees: QuoteFees;
  readonly total: Money;
  /**
   * True only when the merchant's page stated this exact total. A handoff quote
   * is usually not final: the person sees the merchant's own total before paying,
   * and the amount they approve is a ceiling.
   */
  readonly totalIsFinal: boolean;
  readonly paymentMethod: string;
  readonly mode: OrderMode;
  readonly delivery: { readonly summary: string; readonly targetHash: string };
  /**
   * Who is flying, when this quote is a seat. The booking asks for them again
   * even after the quote priced, and the confirm has to answer with the same person.
   */
  readonly traveler?: Traveler;
  /**
   * The cinema booking this quote priced. The order is created from it, so the
   * showing and the guest travel with the terms instead of being asked again.
   */
  readonly cinema?: CinemaBooking;
  readonly createdAt: number;
  readonly expiresAt: number;
  /**
   * Every line the quote covers. Absent on a single-item quote, where the fields
   * above already say everything; present on a basket, where they describe the
   * first line and this describes the rest.
   */
  readonly lines?: readonly QuoteLine[];
}

export interface StartOrderRequest {
  readonly terms: QuoteTerms;
  readonly approvalUrl: string;
  readonly maxSpend: Money;
  /** Salted hash only. The store never receives the caller's user reference. */
  readonly userRefHash: string;
  /**
   * The shopper's own id in the vault, when one is linked. A store that asks for
   * identity verification is answered with the page that finishes it, read for
   * this shopper; without the id the refusal stands and no link can be fetched.
   */
  readonly vaultUserId?: string;
  /**
   * The person's signed consent to charge this exact order's total: a store
   * whose card rail would otherwise ask for its own verification may charge
   * with the card it already holds. A consent for another total or order, or an
   * expired one, is not consent.
   */
  readonly cardConsent?: CardConsent;
  /** The order this placement is for, so a retry resumes the same allowance. */
  readonly orderId?: string;
  /** The order's current terms hash, so a consent for earlier terms never covers it. */
  readonly termsHash?: string;
  /**
   * The total the person approved for this order. A store checkout that states a
   * different total is a new consent: it is never charged on the old approval.
   */
  readonly approvedTotal?: Money;
  /** True once this process has lost the lease. A charge checks it before it submits. */
  readonly abort?: () => boolean;
}

export interface MerchantOrderRef {
  readonly merchantOrderId: string;
  readonly url?: string;
  /** The card allowance the order was paid with, when the merchant minted one. */
  readonly orderIntentId?: string | null;
  /** What the store said when it placed the order, in its own words. */
  readonly reply?: string;
}

export interface MerchantStatus {
  readonly status: OrderStatus;
  readonly detail?: string;
  /** Read off the page or the store's own record by code, never written by a model. */
  readonly observedTotal?: Money;
  readonly receipt?: string;
}

/** How a merchant can be paid: its own page, or a processor's API. */
export type MerchantRailId = 'bank_transfer' | 'paystack' | 'flutterwave' | 'card_vault';

/** Where a person signs in themselves when browser mode needs their own session. */
export interface LoginHandoff {
  readonly url: string;
  readonly instructions: string;
}

/** A merchant session the person established, kept encrypted and with a hard expiry. */
export interface LinkedSession {
  readonly savedAt: number;
  readonly expiresAt: number;
}

export interface MerchantAdapter {
  readonly id: string;
  readonly modes: readonly OrderMode[];
  /** The rails this merchant can be paid through. Anything else is refused. */
  readonly rails: readonly MerchantRailId[];
  /** Domains this adapter may open in a browser. Anything else is refused. */
  readonly allowlist: readonly string[];
  /** True when the store's cart holds several lines and a basket can be quoted. */
  readonly baskets?: boolean;
  /**
   * True when the adapter creates the order and takes payment on the merchant's
   * own payment page — card through the vault, or the bank account details that
   * page states — so no approval page of ours is opened for it.
   */
  readonly selfPays?: boolean;
  search(input: SearchInput, context: MerchantContext): Promise<SearchResult>;
  item(id: string, context: MerchantContext): Promise<ItemDetail>;
  quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms>;
  startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef>;
  /** Null when the store gives no machine-readable signal, as a handoff order does. */
  getStatus(ref: MerchantOrderRef, context: MerchantContext): Promise<MerchantStatus | null>;
  /**
   * Optional: browser merchants need the person's own login. Hand back where they
   * sign in, and keep the session they produce encrypted at rest.
   */
  loginHandoff?(): LoginHandoff;
  /**
   * Optional: pay an approved order on the merchant's own checkout with a vaulted
   * card. Only a merchant that declares the card rail may be asked.
   */
  payByCard?(order: import('./store.ts').StoredOrder, context: MerchantContext,
              vault: import('../payments/vault.ts').CardVault,
              item?: { id: string; quantity: number }, terms?: QuoteTerms,
              hooks?: { onTransaction?: (transactionId: string) => Promise<void> | void; cardConsent?: CardConsent; aborted?: () => boolean }):
    Promise<import('../payments/cardcheckout.ts').CardCheckoutResult>;
  /**
   * Optional: true when the merchant's own payment page is handed to the person
   * to pay on, rather than filled or read here.
   */
  handsOff?(terms: QuoteTerms): boolean;
  /**
   * Optional: create the order and read the bank account details the merchant's
   * own payment page states, for a merchant that takes payment on its page. A
   * merchant that hands its page to the person returns the page instead.
   */
  placeTransfer?(order: import('./store.ts').StoredOrder, context: MerchantContext, terms: QuoteTerms): Promise<{
    readonly instruction?: {
      readonly kind: 'transfer';
      readonly method: string;
      readonly bank: string;
      readonly accountName: string;
      readonly accountNumber: string;
      readonly amount: Money;
      readonly reference?: string;
    };
    readonly handoff?: { readonly url: string; readonly amount: Money };
    readonly placed: { readonly orderNumber: string | null; readonly confirmed: boolean; readonly statusUrl: string | null };
  }>;
  linkSession?(state: unknown, context: MerchantContext): Promise<LinkedSession>;
  unlinkSession?(context: MerchantContext): Promise<boolean>;
  /**
   * Empty the cart this shop holds for the person, for a store whose cart survives
   * between quotes. A cart that cannot be cleared prices the last basket again.
   */
  clearCart?(context: MerchantContext, vendorId: number): Promise<{ cleared: number }>;
}

/** Short-lived search results, keyed per store, query and city. Quotes are never cached. */
export interface SearchCache {
  get(key: string): SearchResult | undefined;
  set(key: string, value: SearchResult, ttlSeconds: number): void;
}

export class MemorySearchCache implements SearchCache {
  readonly #entries = new Map<string, { value: SearchResult; expiresAt: number }>();

  get(key: string): SearchResult | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return { ...entry.value, cached: true };
  }

  set(key: string, value: SearchResult, ttlSeconds: number): void {
    this.#entries.set(key, { value: { ...value, cached: false }, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
}

export class AdapterRegistry {
  readonly #adapters = new Map<string, MerchantAdapter>();

  register(adapter: MerchantAdapter): void {
    if (this.#adapters.has(adapter.id)) throw new Error(`adapter ${adapter.id} already registered`);
    this.#adapters.set(adapter.id, adapter);
  }

  get(id: string): MerchantAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter) throw new Error(`merchant ${id} is not supported`);
    return adapter;
  }

  /** Whether a shop is configured here, so a fan-out can skip one that is not. */
  has(id: string): boolean {
    return this.#adapters.has(id);
  }

  list(): readonly MerchantAdapter[] {
    return [...this.#adapters.values()];
  }
}

const HOST = /^(?:[a-z0-9]|[a-z0-9-]{0,61}[a-z0-9])(?:\.(?:[a-z0-9]|[a-z0-9-]{0,61}[a-z0-9]))+$/i;

/** A URL is openable only when its host is exactly allowlisted or a subdomain of one. */
export function isAllowlisted(raw: string, allowlist: readonly string[]): boolean {
  let host: string;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!HOST.test(host)) return false;
  return allowlist.some((allowed) => {
    const entry = allowed.toLowerCase();
    return host === entry || host.endsWith(`.${entry}`);
  });
}
