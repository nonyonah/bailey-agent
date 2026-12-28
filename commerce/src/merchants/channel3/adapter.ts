/**
 * Channel3 as the discovery shelf.
 *
 * Search here, buy there: a Channel3 result is a product with its image and
 * the store offers that sell it, and every item id it returns is a
 * `crossmint:<offer url>` so the quote and the order run through Crossmint
 * Agent Checkouts on the store's own page. Channel3 never prices a checkout.
 */
import type {
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchItem,
  SearchResult,
  StartOrderRequest,
  Variant,
} from '../../core/merchant.ts';
import { CommerceError } from '../../core/errors.ts';
import { isCurrency, parseMoney, type Money } from '../../core/money.ts';
import { crossmintItemId, CROSSMINT_MERCHANT } from '../crossmint/adapter.ts';
import type { Channel3Client, Channel3Offer, Channel3Product } from './client.ts';

export const CHANNEL3_MERCHANT = 'channel3';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function imageOf(images: unknown): string {
  if (!Array.isArray(images)) return '';
  for (const entry of images) {
    if (typeof entry === 'string' && entry.trim() !== '') return entry.trim();
    if (entry && typeof entry === 'object') {
      const candidate = (entry as { url?: unknown; src?: unknown; thumbnail_url?: unknown; thumbnail?: unknown });
      const picked = text(candidate.url) || text(candidate.src) || text(candidate.thumbnail_url) || text(candidate.thumbnail);
      if (picked !== '') return picked;
    }
  }
  return '';
}

/** The offer a person would buy: in stock when one is, and the cheapest of those. */
function bestOffer(offers: readonly Channel3Offer[] | undefined): { url: string; price: Money } | null {
  let best: { url: string; price: Money; score: number } | null = null;
  for (const offer of offers ?? []) {
    const url = text(offer?.url);
    if (url === '') continue;
    const amount = offer?.price?.price;
    const currency = text(offer?.price?.currency).toUpperCase();
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue;
    if (!isCurrency(currency) || currency === 'USDC') continue;
    let price: Money;
    try {
      price = parseMoney(amount.toFixed(2), currency);
    } catch {
      continue;
    }
    const availability = text(offer?.availability);
    const score = availability === 'InStock' ? 0 : availability === 'LimitedAvailability' ? 1 : availability === 'PreOrder' ? 2 : 3;
    if (best === null || score < best.score || (score === best.score && price.units < best.price.units)) {
      best = { url, price, score };
    }
  }
  return best === null ? null : { url: best.url, price: best.price };
}

export function channel3Item(product: Channel3Product): SearchItem | null {
  const offer = bestOffer(product?.offers);
  if (offer === null) return null;
  let id: string;
  try {
    id = crossmintItemId(offer.url);
  } catch {
    return null;
  }
  const title = text(product?.title) || text(product?.description).slice(0, 120) || 'Product';
  return {
    id,
    merchant: CROSSMINT_MERCHANT,
    title,
    price: offer.price,
    image: imageOf(product?.images),
    url: offer.url,
  };
}

function variantsOf(product: Channel3Product, productUrl: string, price: Money): readonly Variant[] {
  const options = product?.variants?.options;
  if (!Array.isArray(options)) return [];
  const variants: Variant[] = [];
  for (const option of options) {
    for (const value of option?.values ?? []) {
      const label = text(value?.label);
      if (label === '') continue;
      const name = text(option?.name);
      // A Channel3 variant names a style; its own product id is not a store URL,
      // so the checkout still asks for the style and the chip stays informational.
      variants.push({
        id: `${productUrl}#${encodeURIComponent(name || 'style')}=${encodeURIComponent(label)}`,
        title: name ? `${name}: ${label}` : label,
        price,
        available: value?.available !== false && text(value?.available) !== 'OutOfStock' && text(value?.available) !== 'SoldOut',
      });
    }
  }
  return variants;
}

export interface Channel3AdapterOptions {
  readonly client: Channel3Client;
  readonly now?: () => number;
}

export class Channel3Adapter implements MerchantAdapter {
  readonly id = CHANNEL3_MERCHANT;
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails = ['card_vault'] as const;
  readonly allowlist: readonly string[] = [];
  readonly baskets = false;
  readonly #client: Channel3Client;
  /** The last shelf per person, so an item read shows what the search showed. */
  readonly #shelves = new Map<string, readonly Channel3Product[]>();

  constructor(options: Channel3AdapterOptions) {
    this.#client = options.client;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const limit = Math.min(Math.max(input.limit || 10, 1), 30);
    const products = await this.#client.search({
      query: input.query,
      limit,
      ...(context.userId ? { userId: context.userId } : {}),
      ...(context.userRef ? { conversationId: context.userRef.slice(0, 64) } : {}),
    });
    if (this.#shelves.size > 200) {
      const oldest = this.#shelves.keys().next().value;
      if (oldest !== undefined) this.#shelves.delete(oldest);
    }
    this.#shelves.set(context.userId || 'guest', products);
    const items = products.map(channel3Item).filter((item): item is SearchItem => item !== null).slice(0, limit);
    return {
      items,
      cached: false,
      ...(items.length === 0
        ? { note: 'Channel3 matched nothing the store sells in a price Bailey can quote; try a product word the store would use, or a different store.' }
        : {}),
    };
  }

  async item(id: string, context: MerchantContext): Promise<ItemDetail> {
    const url = id.startsWith('crossmint:') ? id.slice('crossmint:'.length) : id;
    const shelf = this.#shelves.get(context.userId || 'guest') ?? [];
    const product = shelf.find((entry) => (entry.offers ?? []).some((offer) => text(offer?.url) === url));
    if (!product) {
      throw new CommerceError('not_found', 'Channel3 has not listed this product in a recent search; search for it again', { url });
    }
    const mapped = channel3Item(product);
    if (mapped === null) throw new CommerceError('not_found', 'Channel3 has no quotable offer for this product', { url });
    return {
      id: mapped.id,
      merchant: CROSSMINT_MERCHANT,
      title: mapped.title,
      price: mapped.price,
      image: mapped.image,
      url: mapped.url,
      variants: variantsOf(product, url, mapped.price),
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    throw new CommerceError('merchant_unsupported', 'Channel3 is the discovery shelf: its items are quoted through Crossmint Agent Checkouts', {
      item_id: request.itemId,
    });
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    throw new CommerceError('merchant_unsupported', 'Channel3 never places an order; the item is bought through Crossmint Agent Checkouts', {
      item_id: request.terms.itemId,
    });
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }
}
