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
import { channel3Market, type Channel3Client, type Channel3Offer, type Channel3Product } from './client.ts';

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

/**
 * The offer a person would buy: the best availability across every offer
 * first, then the cheapest of those in the preferred currency. Amounts in
 * different currencies are never compared directly — the API converts a USD
 * price to naira at the market rate, so a USD offer is preferred when one is
 * in the best-availability tier and naira is the fallback.
 */
function bestOffer(offers: readonly Channel3Offer[] | undefined): { url: string; price: Money } | null {
  const candidates: Array<{ url: string; price: Money; currency: string; score: number }> = [];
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
    candidates.push({ url, price, currency, score });
  }
  if (candidates.length === 0) return null;
  const bestScore = Math.min(...candidates.map((candidate) => candidate.score));
  const tier = candidates.filter((candidate) => candidate.score === bestScore);
  const preferredCurrency = tier.some((candidate) => candidate.currency === 'USD')
    ? 'USD'
    : tier.some((candidate) => candidate.currency === 'NGN')
      ? 'NGN'
      : tier[0]!.currency;
  const preferred = tier
    .filter((candidate) => candidate.currency === preferredCurrency)
    .reduce((best, candidate) => (candidate.price.units < best.price.units ? candidate : best));
  return { url: preferred.url, price: preferred.price };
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

function variantsOf(product: Channel3Product, price: Money): readonly Variant[] {
  const options = product?.variants?.options;
  if (!Array.isArray(options)) return [];
  const variants: Variant[] = [];
  for (const option of options) {
    for (const value of option?.values ?? []) {
      const label = text(value?.label);
      if (label === '') continue;
      const name = text(option?.name);
      // A Channel3 variant names a style, not a store URL: the id carries no
      // merchant prefix, so the checkout still asks for the style and the chip
      // stays informational.
      variants.push({
        id: `${encodeURIComponent(name || 'style')}=${encodeURIComponent(label)}`,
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
  /** Products seen in recent searches, by offer url, so an item read needs no shopper context. */
  readonly #products = new Map<string, Channel3Product>();

  constructor(options: Channel3AdapterOptions) {
    this.#client = options.client;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const limit = Math.min(Math.max(input.limit || 10, 1), 30);
    // The salted user id is the only identity Channel3 sees; the raw reference
    // (an email or phone) never leaves this service.
    // Channel3 prices for a fixed set of markets and currencies; Nigeria is not
    // one of them. A person elsewhere is searched as the US in dollars, and the
    // API converts the dollar price into the money they spend.
    const products = await this.#client.search({
      query: input.query,
      limit,
      ...(context.userId ? { userId: context.userId } : {}),
      ...channel3Market(context.country),
    });
    for (const product of products) {
      for (const offer of product.offers ?? []) {
        const url = text(offer?.url);
        if (url !== '') this.#products.set(url, product);
      }
    }
    if (this.#products.size > 2000) {
      const oldest = this.#products.keys().next().value;
      if (oldest !== undefined) this.#products.delete(oldest);
    }
    const items = products.map(channel3Item).filter((item): item is SearchItem => item !== null).slice(0, limit);
    return {
      items,
      cached: false,
      ...(items.length === 0
        ? { note: 'Nothing on the global shelf matched in a price Bailey can quote; try a product word the store would use, or a different store.' }
        : {
            // The shelf lists the lowest offer across a product's sizes and
            // colours; the store sets the price for the size picked, so the
            // shelf price is not the price of every variant.
            note: 'The price on each shelf result is the lowest offer across that product’s sizes and colours, not the price of every size. A store’s size can cost more: quote the product link to get the store’s own checkout total for the size before telling the person what it costs, and never promise the shelf price.',
          }),
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const url = id.startsWith('crossmint:') ? id.slice('crossmint:'.length) : id;
    const product = this.#products.get(url);
    if (!product) {
      throw new CommerceError('not_found', 'this product is not on the shelf from a recent search; search for it again', { url });
    }
    const mapped = channel3Item(product);
    if (mapped === null) throw new CommerceError('not_found', 'no quotable offer for this product', { url });
    return {
      id: mapped.id,
      merchant: CROSSMINT_MERCHANT,
      title: mapped.title,
      price: mapped.price,
      image: mapped.image,
      url: mapped.url,
      variants: variantsOf(product, mapped.price),
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    throw new CommerceError('merchant_unsupported', 'this item is quoted on the store’s own checkout', {
      item_id: request.itemId,
    });
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    throw new CommerceError('merchant_unsupported', 'this shelf never places an order; the item is bought on the store’s own checkout', {
      item_id: request.terms.itemId,
    });
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }
}
