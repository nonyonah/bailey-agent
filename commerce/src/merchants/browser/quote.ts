/**
 * A price from a product page we have never integrated.
 *
 * This is what "give it a link and it buys it" starts with: open the page a
 * person named, read what the page says about itself, and answer with a price —
 * no feed, no adapter, no partnership. Structured data first (JSON-LD `Product`,
 * then OpenGraph, then microdata), because those are the only parts of a shop we
 * can read without guessing at markup.
 *
 * It reads. It never adds to a cart, signs anything or pays: quoting a page is
 * safe to do before anyone has agreed to anything.
 */
import { CommerceError } from '../../core/errors.ts';
import type { Money } from '../../core/money.ts';
import { parseMoney } from '../../core/money.ts';
import type { BrowserProvider, Run } from '../../browser/session.ts';
import { storeAddress } from '../resolver.ts';

export interface PageQuote {
  /** The page we read, after any redirect. */
  readonly url: string;
  readonly title: string;
  readonly price: Money;
  /** `in_stock`, `out_of_stock`, or null when the page does not say. */
  readonly availability: 'in_stock' | 'out_of_stock' | null;
  readonly image: string;
  /** Which part of the page the price came from, for the record. */
  readonly source: 'json-ld' | 'opengraph' | 'microdata' | 'visible';
}

export interface QuoteOptions {
  readonly provider: BrowserProvider;
  readonly url: string;
  readonly userId: string;
  readonly city?: string;
  readonly device?: 'desktop' | 'mobile';
}

/**
 * Runs inside the page. Kept as a single function so it can be handed to
 * `page.evaluate` without closing over anything in the API process.
 */
export function readOffer(): {
  title: string;
  price: string;
  currency: string;
  availability: string;
  image: string;
  source: 'json-ld' | 'opengraph' | 'microdata' | 'visible' | 'none';
} {
  const text = (node: Element | null): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const meta = (names: string[]): string => {
    for (const name of names) {
      const value = document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.getAttribute('content') ?? '';
      if (value.trim() !== '') return value.trim();
    }
    return '';
  };

  type OfferNode = { price?: unknown; priceCurrency?: unknown; availability?: unknown; lowPrice?: unknown };
  const offerOf = (node: Record<string, unknown>): OfferNode | undefined => {
    const offers = node.offers as OfferNode | OfferNode[] | undefined;
    if (!offers) return undefined;
    return Array.isArray(offers) ? offers[0] : offers;
  };
  const priceText = (offer: OfferNode | undefined): string => {
    if (!offer) return '';
    for (const value of [offer.price, offer.lowPrice]) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
  };
  const walk = (node: unknown, depth = 0): { title: string; offer: OfferNode } | null => {
    if (depth > 6 || node === null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = walk(child, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    const types = Array.isArray(record['@type']) ? (record['@type'] as unknown[]) : [record['@type']];
    if (types.includes('Product')) {
      const offer = offerOf(record);
      if (priceText(offer)) {
        return { title: typeof record.name === 'string' ? record.name.trim() : '', offer: offer ?? {} };
      }
    }
    return walk(record['@graph'], depth + 1);
  };

  for (const block of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      const found = walk(JSON.parse(block.textContent ?? ''));
      if (!found) continue;
      const offer = found.offer;
      return {
        title: found.title || text(document.querySelector('h1')),
        price: priceText(offer),
        currency: typeof offer.priceCurrency === 'string' ? offer.priceCurrency : '',
        availability: typeof offer.availability === 'string' ? offer.availability : '',
        image: meta(['og:image']),
        source: 'json-ld',
      };
    } catch {
      continue;
    }
  }

  const ogPrice = meta(['product:price:amount', 'og:price:amount']);
  if (ogPrice) {
    return {
      title: meta(['og:title']) || text(document.querySelector('h1')),
      price: ogPrice,
      currency: meta(['product:price:currency', 'og:price:currency']),
      availability: meta(['product:availability', 'og:availability']),
      image: meta(['og:image']),
      source: 'opengraph',
    };
  }

  const itemprop = text(document.querySelector('[itemprop="price"]'));
  if (itemprop) {
    return {
      title: text(document.querySelector('[itemprop="name"]')) || text(document.querySelector('h1')),
      price: itemprop,
      currency: document.querySelector('[itemprop="priceCurrency"]')?.getAttribute('content') ?? '',
      availability: document.querySelector('[itemprop="availability"]')?.getAttribute('href') ?? '',
      image: meta(['og:image']),
      source: 'microdata',
    };
  }

  // Last resort: the price a person would read off the screen. Many shops render
  // it as plain text and publish nothing structured, so this is the only way to
  // quote them — but it must not pick a crossed-out price or a "was" figure.
  const currencyOf = (raw: string): string => {
    const value = raw.toUpperCase();
    if (value.includes('₦') || value.includes('NGN')) return 'NGN';
    if (value.includes('$') || value.includes('USD')) return 'USD';
    return '';
  };
  const PRICE = /(₦|NGN|\$|USD)\s?([0-9][0-9,.]*)/i;
  const ignored = (node: Element): boolean => {
    for (let current: Element | null = node; current; current = current.parentElement) {
      const tag = current.tagName.toLowerCase();
      if (tag === 'del' || tag === 's') return true;
      const marker = `${current.className} ${current.getAttribute('data-cy') ?? ''}`.toLowerCase();
      if (/(old|was|strike|previous|compare)/.test(marker)) return true;
    }
    return false;
  };
  const candidates = Array.from(document.querySelectorAll('body *')).filter((node) => {
    if (node.children.length > 0) return false;
    const value = text(node);
    if (value.length === 0 || value.length > 48) return false;
    return PRICE.test(value) && !ignored(node);
  });
  const visible = candidates[0];
  if (visible) {
    const value = text(visible);
    const match = PRICE.exec(value);
    const price = (match?.[2] ?? '').replace(/,/g, '');
    if (price) {
      return {
        title: text(document.querySelector('h1')) || meta(['og:title']),
        price,
        currency: currencyOf(match?.[1] ?? ''),
        availability: '',
        image: meta(['og:image']),
        source: 'visible',
      };
    }
  }

  return { title: text(document.querySelector('h1')), price: '', currency: '', availability: '', image: '', source: 'none' };
}

/** Availability words differ per store; both schemas say "InStock"/"instock". */
function availabilityOf(raw: string): 'in_stock' | 'out_of_stock' | null {
  const value = raw.toLowerCase();
  if (value === '') return null;
  if (value.includes('outofstock') || value.includes('out_of_stock') || value.includes('soldout')) return 'out_of_stock';
  if (value.includes('instock') || value.includes('in_stock')) return 'in_stock';
  return null;
}

/**
 * Open the page and answer with what it says. A page that states no price is a
 * refusal rather than a guess: a quote with an invented number is worse than
 * none at all.
 */
export async function quotePage(options: QuoteOptions): Promise<PageQuote> {
  const address = storeAddress(options.url);
  if (!address.url) throw new CommerceError('invalid_input', 'a quote needs a product page, not a store');

  return options.provider.run(
    {
      userId: options.userId,
      city: options.city ?? 'Lagos',
      device: options.device ?? 'desktop',
      allowlist: [address.host],
    },
    async (run: Run) => {
      await run.open(address.url as string);
      await run.audit('quote_read', { target: address.url });
      const read = await run.page.evaluate(readOffer);
      if (read.source === 'none' || read.price === '') {
        throw new CommerceError(
          'merchant_unsupported',
          'this page does not state a price anywhere a machine can read it, so it cannot be quoted',
        );
      }
      const currency = (read.currency || 'NGN').toUpperCase();
      if (currency !== 'NGN' && currency !== 'USD') {
        throw new CommerceError('merchant_unsupported', `this page prices in ${currency}, which this API does not quote`);
      }
      let price: Money;
      try {
        price = parseMoney(read.price, currency);
      } catch {
        throw new CommerceError('merchant_unsupported', `the page states a price this API cannot read: ${read.price}`);
      }
      return {
        url: run.page.url(),
        title: read.title || address.host,
        price,
        availability: availabilityOf(read.availability),
        image: read.image,
        source: read.source,
      };
    },
  );
}
