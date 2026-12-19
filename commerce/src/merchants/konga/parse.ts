/**
 * Reading Konga's own pages.
 *
 * Konga draws its catalogue in the browser: the HTML that arrives holds no
 * products, so everything here runs against the page after it has drawn itself.
 * Each card names its product and sku in data attributes, and its text carries the
 * discount, the price, the was-price and the delivery line — which is what these
 * functions read. Nothing here composes a price.
 */
import { CommerceError } from '../../core/errors.ts';
import { parseMoney, type Money } from '../../core/money.ts';

export const KONGA_MERCHANT = 'konga';
export const KONGA_ORIGIN = 'https://www.konga.com';
export const KONGA_ITEM_PREFIX = `${KONGA_MERCHANT}:`;

/** One card as the page drew it, before any parsing. */
export interface RawCard {
  readonly href: string;
  readonly sku: string;
  readonly text: string;
  readonly image: string;
}

export interface KongaCard {
  /** The path after `/product/`, which is the id we hand back and open again. */
  readonly id: string;
  readonly sku: string;
  readonly title: string;
  readonly price: Money;
  readonly wasPrice: Money | null;
  readonly image: string;
  readonly url: string;
  readonly available: boolean;
  /** The delivery line the card states, such as `Same Day Delivery, Lagos`. */
  readonly delivery: string | null;
  readonly seller: string | null;
}

/** The product page as the page drew it. */
export interface RawProduct {
  /** The document title, which Konga sets to the product name once it has drawn. */
  readonly title: string;
  /** The name the product panel states, empty when the page drew no panel. */
  readonly name: string;
  readonly prices: readonly string[];
  readonly buttons: ReadonlyArray<{ text: string; disabled: boolean }>;
  readonly delivery: string;
  readonly image: string;
  readonly outOfStock: boolean;
}

export interface KongaProduct {
  readonly id: string;
  readonly title: string;
  readonly price: Money;
  readonly wasPrice: Money | null;
  readonly image: string;
  readonly url: string;
  readonly available: boolean;
  readonly delivery: string | null;
}

/** The cart page as the page drew it. */
export interface RawCart {
  readonly text: string;
  readonly empty: boolean;
}

export interface KongaCart {
  readonly subtotal: Money | null;
  readonly delivery: Money | null;
  readonly total: Money | null;
}

/**
 * The amounts a cart page states, read by their labels rather than by position:
 * a cart that names a subtotal, a delivery and a total is a final total, and one
 * that names only a total is not.
 */
export function parseCart(raw: RawCart): KongaCart {
  const text = raw.text.replace(/\s+/g, ' ');
  const labelled = new Map<string, Money>();
  // Subtotal is matched before total so the longer label wins.
  for (const match of text.matchAll(/(subtotal|delivery(?:\s+fee)?|shipping(?:\s+fee)?|total)\s*[:\-]?\s*₦\s?([\d,]+(?:\.\d+)?)/gi)) {
    const label = String(match[1]).toLowerCase();
    const amount = money(String(match[2]));
    if (amount === null) continue;
    const key = label.startsWith('sub') ? 'subtotal' : label.startsWith('total') ? 'total' : 'delivery';
    if (!labelled.has(key)) labelled.set(key, amount);
  }
  return {
    subtotal: labelled.get('subtotal') ?? null,
    delivery: labelled.get('delivery') ?? null,
    total: labelled.get('total') ?? null,
  };
}

/** What a page that drew no products actually was. */
export interface PageInspection {
  readonly url: string;
  readonly title: string;
  readonly cards: number;
  readonly challenge: string | null;
}

export function kongaItemId(slugPath: string): string {
  const path = slugPath.split('?')[0]?.split('#')[0] ?? '';
  const last = path.split('/').filter(Boolean).pop() ?? '';
  if (last === '') throw new CommerceError('invalid_input', 'a Konga item id carries its product path after konga:');
  return `${KONGA_ITEM_PREFIX}${last}`;
}

/** The store's own sku, which its cart takes, out of a `konga:<slug-sku>` id. */
export function kongaSkuOf(itemId: string): number | null {
  const slug = itemId.startsWith(KONGA_ITEM_PREFIX) ? itemId.slice(KONGA_ITEM_PREFIX.length) : itemId;
  const match = /-(\d{3,})$/.exec(slug.trim());
  if (match === null) return null;
  const sku = Number(match[1]);
  return Number.isSafeInteger(sku) && sku > 0 ? sku : null;
}

/** The path we open for a `konga:<slug-sku>` id. */
export function kongaProductPath(itemId: string): string {
  if (!itemId.startsWith(KONGA_ITEM_PREFIX)) {
    throw new CommerceError('invalid_input', 'a Konga item id starts with konga:');
  }
  const slug = itemId.slice(KONGA_ITEM_PREFIX.length).trim();
  if (slug === '') throw new CommerceError('invalid_input', 'a Konga item id carries its product path after konga:');
  return `/product/${slug}`;
}

function money(text: string): Money | null {
  try {
    return parseMoney(text.replace(/,/g, ''), 'NGN');
  } catch {
    return null;
  }
}

/**
 * A card's text, as the page writes it:
 * `-4% QASA High Power Blender & Grinder - 2L ₦115,000 ₦120,000 Same Day Delivery, Lagos Sold by: Konga`
 */
export function parseCard(raw: RawCard): KongaCard | null {
  const text = raw.text.replace(/\s+/g, ' ').trim();
  if (text === '' || raw.href === '') return null;
  const prices = Array.from(text.matchAll(/₦\s?([\d,]+(?:\.\d+)?)/g))
    .map((match) => money(String(match[1])))
    .filter((entry): entry is Money => entry !== null);
  const price = prices[0];
  if (price === undefined) return null;
  const title = text.replace(/^-\s?\d+%\s*/, '').split('₦')[0]?.trim() ?? '';
  if (title === '') return null;
  const delivery = text.match(/(?:same day|next day) delivery[^₦]*?(?=sold by|$)/i)?.[0]?.trim() ?? null;
  const seller = text.match(/sold by:\s*([^₦]+?)(?:\s*\(|$)/i)?.[1]?.trim() ?? null;
  return {
    id: kongaItemId(raw.href),
    sku: raw.sku,
    title,
    price,
    wasPrice: prices[1] ?? null,
    image: raw.image,
    url: raw.href.startsWith('http') ? raw.href : `${KONGA_ORIGIN}${raw.href}`,
    available: !/out of stock|unavailable/i.test(text),
    delivery,
    seller,
  };
}

export function parseProduct(raw: RawProduct, itemId: string, origin: string = KONGA_ORIGIN): KongaProduct {
  // The panel's own name first: Konga's document title is generic until the page
  // has finished drawing, and a generic title is not a product name.
  const title = (raw.name.trim() || raw.title.replace(/\s*\|\s*Konga\s*$/i, '').trim()).trim();
  const prices = raw.prices.map((entry) => money(entry)).filter((entry): entry is Money => entry !== null);
  const price = prices[0];
  if (title === '' || price === undefined) {
    throw new CommerceError('store_unavailable', 'this Konga page did not state a product and a price');
  }
  // Konga keeps the buy controls in the page whether or not it can be bought, so an
  // enabled control is what says it can be, and an explicit out-of-stock line wins.
  const available = !raw.outOfStock && raw.buttons.some((button) => /add to cart|buy now/i.test(button.text) && !button.disabled);
  return {
    id: itemId,
    title,
    price,
    wasPrice: prices[1] ?? null,
    image: raw.image,
    url: `${origin.replace(/\/$/, '')}${kongaProductPath(itemId)}`,
    available,
    delivery: raw.delivery.trim() === '' ? null : raw.delivery.replace(/\s+/g, ' ').trim().slice(0, 200),
  };
}

/** The challenge title Cloudflare leaves behind when it refuses a browser. */
export function challengeFrom(title: string): string | null {
  const match = /just a moment|attention required|access denied|verify you are human/i.exec(title);
  return match ? match[0].toLowerCase() : null;
}
