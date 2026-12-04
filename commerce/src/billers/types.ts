/**
 * Selling airtime, data and TV, beside the stores that sell goods.
 *
 * A biller product is fixed: one SKU, one price, no cart, no delivery, no page to
 * drive. The provider takes a recipient and an amount and either tops up or does not.
 * That is a different shape from a store checkout, so it gets its own contract rather
 * than a `MerchantAdapter` bent to fit one.
 */
import type { Money } from '../core/money.ts';

export type BillerKind = 'airtime' | 'data' | 'tv';

/** What identifies the account a top-up lands on: a phone number, or a smartcard. */
export type BillerAccount = 'phone' | 'smartcard';

/** What a person can buy: one service, one stated amount. */
export interface BillerSku {
  /** Stable across restarts and readable in an audit line: `mtn-airtime-1000`. */
  readonly id: string;
  readonly kind: BillerKind;
  /** `mtn`, `airtel`, `glo`, `9mobile`, `dstv`, `gotv`, `startimes`. Lower case. */
  readonly network: string;
  /** What the person sees, before they pay. */
  readonly title: string;
  /**
   * The provider's service code — `mtn` for airtime, `mtn-data` for a bundle, `dstv`
   * for TV. The provider reads this; we never derive it from the network name.
   */
  readonly serviceId: string;
  /**
   * The provider's code for one bundle or TV package. Absent for airtime, where the
   * amount is the product.
   */
  readonly variationCode?: string;
  /** Which kind of number the top-up lands on, so it is validated before it is sent. */
  readonly account: BillerAccount;
  /** What this SKU costs. Fixed, and the only price we ever state for it. */
  readonly amount: Money;
}

/** Who the top-up goes to, already normalized for the provider. */
export interface BillerRecipient {
  /** What the person typed, normalized: `08031234567` or a smartcard number. */
  readonly local: string;
  /** The digits the provider wants, without the leading zero. Unchanged for smartcards. */
  readonly national: string;
  /** The country the number belongs to. Nigeria only, today. */
  readonly countryCode: 'NG';
}

export interface BillerPayment {
  readonly kind: 'paid' | 'pending' | 'failed' | 'unknown';
  /** The provider's reference. Never a card number, never a secret. */
  readonly reference: string;
}

export interface BillerProvider {
  readonly id: string;
  /** False means every pay refuses rather than silently doing nothing. */
  readonly enabled: boolean;
  /**
   * Sends the top-up. One call, one recipient, one amount — the SKU the caller was
   * quoted, never an amount invented here. The idempotency key is the provider's
   * `request_id`, so a retry after an unanswered call cannot buy twice.
   */
  pay(input: { sku: BillerSku; recipient: BillerRecipient }, idempotencyKey: string): Promise<BillerPayment>;
  /**
   * What the provider now says about a top-up it already took. Null when the provider
   * offers no way to ask.
   */
  status(reference: string, requestId: string): Promise<BillerPayment | null>;
}

/** Off is the default: a biller with no provider is a biller nobody can spend on. */
export class DisabledBiller implements BillerProvider {
  readonly id = 'none' as const;
  readonly enabled = false;

  async pay(): Promise<never> {
    throw new Error('the biller is off; no provider is configured');
  }

  async status(): Promise<null> {
    return null;
  }
}
