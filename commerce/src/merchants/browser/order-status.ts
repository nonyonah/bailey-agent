/**
 * What a store's own order page says about an order we did not pay for.
 *
 * A person-paid transfer never passes through us, so the only witness to the money
 * arriving is the store's own page — the tokenised "view your order" link its
 * confirmation offers, which needs no login and later shows the carrier's waybill.
 * This module reads that page and nothing else: it does not sign in, add anything to
 * a cart, or press a control. Its job is to turn one page of prose into the two
 * facts the order machine can use, plus the tracking the person actually wants.
 */
import { CommerceError } from '../../core/errors.ts';
import type { MerchantStatus } from '../../core/merchant.ts';
import type { BrowserProvider } from '../../browser/session.ts';

/** What a status page said, in the words it used. */
export interface ObservedOrder {
  /** The store says the money arrived. */
  readonly paid: boolean;
  /** The store accepted the order as its own. */
  readonly placed: boolean;
  /** The store says it left, or is ready to leave. */
  readonly shipped: boolean;
  readonly delivered: boolean;
  /** The page said the payment did not go through. */
  readonly unsuccessful: boolean;
  readonly tracking: string | null;
  readonly carrier: string | null;
  /** The page's own words, kept short, so a claim can be checked later. */
  readonly evidence: string;
}

const PAID = /\bpaid\b|payment (?:received|confirmed|complete)|fully paid/i;
const PLACED = /\border (?:received|confirmed|confirmed|placed|accepted)\b|thank you for your order|we(?:'ve| have) received your order/i;
const SHIPPED = /\bshipped\b|\bfulfilled\b|\bdispatched\b|out for delivery|in transit|on the way/i;
const DELIVERED = /\bdelivered\b/i;
const FAILED = /\b(payment failed|failed payment|transaction failed|payment unsuccessful|unsuccessful|payment declined|payment cancelled|payment canceled)\b/i;

/** A waybill, in the shapes Nigerian couriers print them. */
const TRACKING = [
  /\btracking\s*(?:number|no\.?|id)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{5,24})\b/i,
  /\bwaybill\s*(?:number|no\.?)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{5,24})\b/i,
];
const CARRIERS = /\b(gig|dhl|fedex|ups|nipost|kwik|sendbox|redstar|gigm|tcg)\b/i;

export function readStatusText(text: string): ObservedOrder {
  const flat = text.replace(/\s+/g, ' ').trim();
  const tracking = TRACKING.map((pattern) => pattern.exec(flat)?.[1]).find((found) => found !== undefined) ?? null;
  const carrier = CARRIERS.exec(flat)?.[1]?.toUpperCase() ?? null;
  return {
    paid: PAID.test(flat),
    placed: PLACED.test(flat),
    shipped: SHIPPED.test(flat),
    delivered: DELIVERED.test(flat),
    unsuccessful: FAILED.test(flat) && !PAID.test(flat),
    tracking: tracking ? tracking.toUpperCase() : null,
    carrier,
    evidence: flat.slice(0, 400),
  };
}

/**
 * Open the store's order page and read it. The run is scoped to that one host and
 * carries no session of ours: the link is its own credential.
 */
export async function observeOrderPage(input: {
  provider: BrowserProvider;
  url: string;
  userId: string;
  city: string;
  device: 'desktop' | 'mobile';
}): Promise<{ observed: ObservedOrder; url: string }> {
  let host: string;
  try {
    host = new URL(input.url).hostname;
  } catch {
    throw new CommerceError('invalid_input', 'an order status link must be a URL');
  }
  return input.provider.run(
    { userId: input.userId, city: input.city, device: input.device, allowlist: [host] },
    async (run) => {
      await run.open(input.url);
      const text = await run.page.locator('body').innerText().catch(() => '');
      const observed = readStatusText(text);
      await run.audit('order_observed', {
        url: input.url,
        paid: observed.paid,
        shipped: observed.shipped,
        delivered: observed.delivered,
        tracking: observed.tracking,
      });
      return { observed, url: run.page.url() };
    },
  );
}

/**
 * The status the order machine understands, from what the page said. A page that
 * says delivered is also shipped; a page that says shipped implies the order was
 * accepted and paid, because a store does not dispatch an unpaid order.
 */
export function statusFrom(observed: ObservedOrder): MerchantStatus | null {
  if (!observed.shipped && !observed.delivered && !observed.paid && !observed.placed) return null;
  const status = observed.delivered || observed.shipped ? 'shipped' : 'placed';
  return {
    status,
    ...(observed.tracking ? { detail: `${observed.carrier ?? 'carrier'} ${observed.tracking}`.trim() } : {}),
    ...(observed.tracking ? { receipt: observed.tracking } : {}),
  };
}
