/**
 * Quoting one item from Supermart's own catalogue.
 *
 * The item id a search answers with is `supermart:<handle>`, so a quote for it is
 * the product page the handle names: its own title, its own price, and whether it
 * is in stock. There is no adapter to ask and nothing to guess — the page states
 * the price, and shipping only appears at the checkout, so the total is not final
 * and the person approves a ceiling rather than an exact figure.
 */
import { CommerceError } from '../../core/errors.ts';
import type { DeliveryTarget, QuoteTerms } from '../../core/merchant.ts';
import type { BrowserProvider } from '../../browser/session.ts';
import { quotePage } from '../browser/quote.ts';
import { hashTerms } from '../../core/ids.ts';
import { SUPERMART_MERCHANT, SUPERMART_ORIGIN } from './search.ts';

/** The prefix that makes an item id route back to this store. */
export const SUPERMART_ITEM_PREFIX = `${SUPERMART_MERCHANT}:`;

/** Longer than a page read, shorter than a stale price: a quote is good for a quarter hour. */
const QUOTE_TTL_MS = 15 * 60 * 1000;

export function isSupermartItemId(itemId: string): boolean {
  return itemId.startsWith(SUPERMART_ITEM_PREFIX);
}

/** The product handle inside a `supermart:<handle>` id. */
export function supermartHandle(itemId: string): string {
  const handle = isSupermartItemId(itemId) ? itemId.slice(SUPERMART_ITEM_PREFIX.length).trim() : '';
  if (handle === '') {
    throw new CommerceError('invalid_input', 'a Supermart item id carries its product handle after supermart:');
  }
  return handle;
}

export interface SupermartQuoteInput {
  /** Null when the deployment has no browser to read a page with. */
  readonly provider: BrowserProvider | null | undefined;
  /** Who the page is read as; the browser session is keyed by it. */
  readonly userId: string;
  readonly itemId: string;
  readonly quantity?: number;
  readonly delivery: DeliveryTarget;
  readonly city?: string;
  /** Where the shop is. Only a test points this somewhere else. */
  readonly origin?: string;
  readonly now?: number;
}

export async function supermartQuote(input: SupermartQuoteInput): Promise<QuoteTerms> {
  if (!input.provider) {
    throw new CommerceError('rail_unavailable', 'this deployment has no browser to read a store page with, so a Supermart item cannot be quoted');
  }
  const handle = supermartHandle(input.itemId);
  const origin = input.origin ?? SUPERMART_ORIGIN;
  const quantity = Math.min(Math.max(Math.trunc(input.quantity ?? 1) || 1, 1), 99);
  const page = await quotePage({
    provider: input.provider,
    url: `${origin}/products/${encodeURIComponent(handle)}`,
    userId: input.userId,
    ...(input.city === undefined ? {} : { city: input.city }),
  });
  if (page.availability === 'out_of_stock') {
    throw new CommerceError('merchant_unsupported', `${page.title} is out of stock at Supermart`);
  }

  const unitPrice = page.price;
  const zero = { currency: unitPrice.currency, units: 0 };
  const subtotal = { currency: unitPrice.currency, units: unitPrice.units * quantity };
  const summary = input.delivery.type === 'address'
    ? `${input.delivery.address.city}, ${input.delivery.address.state}`
    : 'Lagos';
  const now = input.now ?? Date.now();
  return {
    merchant: SUPERMART_MERCHANT,
    itemId: input.itemId,
    title: page.title,
    quantity,
    unitPrice,
    subtotal,
    // The page states the item's price; shipping is decided at the store's own
    // checkout, which the person's approval covers as a ceiling.
    fees: { delivery: zero, service: zero, other: [] },
    total: subtotal,
    totalIsFinal: false,
    paymentMethod: 'vaulted_card',
    mode: 'browser',
    delivery: { summary, targetHash: hashTerms(input.delivery) },
    createdAt: now,
    expiresAt: now + QUOTE_TTL_MS,
  };
}
