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

const PAID = /\bpaid\b|\bpayment (?:was |is )?(?:received|confirmed|complete|completed|successful|successfully|succeeded|success|approved)\b|\btransaction (?:was |is )?(?:successful|successfully|complete|completed|approved)\b|\bfully paid\b|\bpaid in full\b|\bamount paid\b|\bsuccessfully paid\b|\bpaid successfully\b/i;
const NOT_PAID = /\b(?:not|never|un)[- ]?paid\b|\bnot yet (?:been )?paid\b|\byet to be paid\b|\bpayment (?:is |still )?pending\b|\bawaiting payment\b|\bpayment (?:was |is |has )?(?:not|never)\b|\bno payment (?:was |has been )?(?:received|made|taken)\b|\bamount due\b|\bbalance due\b|\bamount paid\s*[:#-]?\s*(?:₦|ngn|\$|usd)?\s*0(?:\.00)?\b/i;
const PLACED = /\border (?:was |is |has been )?(?:received|confirmed|placed|accepted|complete|completed)\b|\bthank you for your order\b|\bwe(?:'ve| have) received your order\b|\bbooking (?:was |is |has been )?(?:confirmed|complete|completed|successful)\b|\breservation (?:was |is |has been )?confirmed\b|\border confirmation\b/i;
const SHIPPED = /\bshipped\b|\bfulfilled\b|\bdispatched\b|out for delivery|in transit|on the way/i;
const DELIVERED = /\bdelivered\b/i;
const FAILED = /\bpayment (?:failed|declined|unsuccessful|not successful|cancelled|canceled|rejected|error)\b|\btransaction (?:failed|declined|unsuccessful|cancelled|canceled|rejected|error)\b|\bfailed payment\b|\b(?:payment|transaction|card|charge) (?:was |has been )?declined\b|\binsufficient funds?\b|\b(?:payment|transaction) (?:could not|was not|wasn't) (?:be )?(?:completed|processed|successful)\b|\bunsuccessful\b/i;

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
  const failed = FAILED.test(flat);
  const paidClaim = PAID.test(flat) && !NOT_PAID.test(flat) && !failed;
  return {
    paid: paidClaim,
    placed: PLACED.test(flat),
    shipped: SHIPPED.test(flat),
    delivered: DELIVERED.test(flat),
    unsuccessful: failed,
    tracking: tracking ? tracking.toUpperCase() : null,
    carrier,
    evidence: flat.slice(0, 400),
  };
}

/**
 * Hosts many unrelated sites share. Collapsing to the parent would let a look
 * at one of them open any other, so the allowlist stays on the host itself.
 */
const SHARED_SITES = new Set([
  'github.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'herokuapp.com',
  'cloudfront.net',
  'amazonaws.com',
  'azurewebsites.net',
  'web.app',
  'firebaseapp.com',
  'workers.dev',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'ngrok.io',
  'ngrok.app',
  'trycloudflare.com',
  'myshopify.com',
  'square.site',
  'wixsite.com',
  'webflow.io',
  'blogspot.com',
  'wordpress.com',
]);

/** The site a host belongs to, so another subdomain of the same store is the same site. */
export function siteOf(host: string): string {
  const labels = host.toLowerCase().split('.').filter((label) => label !== '');
  if (labels.length <= 2) return host.toLowerCase();
  const secondLevel = labels[labels.length - 2] ?? '';
  const third = labels[labels.length - 3] ?? '';
  const registrable = ['co', 'com', 'org', 'net', 'gov', 'ac'].includes(secondLevel) && third !== '' && labels.length >= 3
    ? labels.slice(-3).join('.')
    : labels.slice(-2).join('.');
  if (SHARED_SITES.has(registrable)) return host.toLowerCase();
  return registrable;
}

/**
 * Checkout and booking engines a store's own page embeds, allowed alongside the
 * page's own site so the embedded step can render and be read.
 */
const PAGE_EMBEDS: Readonly<Record<string, readonly string[]>> = {
  'genesiscinemas.com': ['internet-ticketing.com', 'taposapp.com'],
};

/**
 * Open the store's order page and read it. The run is scoped to that store's own
 * site (and the checkout engine its page embeds) and carries no session of ours:
 * the link is its own credential.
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
  const site = siteOf(host);
  const allowlist = [...new Set([host, site, ...(PAGE_EMBEDS[site] ?? [])])];
  return input.provider.run(
    { userId: input.userId, city: input.city, device: input.device, allowlist },
    async (run) => {
      await run.open(input.url);
      // A store's checkout (Genesis's booking flow, for one) lives in an iframe:
      // the page's own body says little, and the frame says whether it was paid.
      const body = await run.page.locator('body').innerText().catch(() => '');
      const frames = typeof run.page.frames === 'function' ? run.page.frames() : [];
      const pageUrl = typeof run.page.url === 'function' ? run.page.url() : input.url;
      const frameTexts: string[] = [];
      for (const frame of frames) {
        const frameUrl = typeof frame.url === 'function' ? frame.url() : '';
        // The page's own body is already read. A frame with no URL, or a
        // hostless frame (about:blank), is not trusted: an embed can say "paid"
        // without being the store.
        if (frameUrl === '' || frameUrl === pageUrl) continue;
        let frameHost = '';
        try {
          frameHost = new URL(frameUrl).hostname;
        } catch {
          continue;
        }
        if (frameHost === '') continue;
        if (frameHost !== host && !allowlist.includes(frameHost) && siteOf(frameHost) !== site) continue;
        const text = await frame.locator('body').innerText().catch(() => '');
        if (text.trim() !== '') frameTexts.push(text);
      }
      const text = [body, ...frameTexts].join(' ');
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
