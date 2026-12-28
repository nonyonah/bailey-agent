/**
 * Shopify's Global Catalog as a discovery shelf beside Channel3.
 *
 * Every item it returns is a `crossmint:<store url>` link: Crossmint Agent
 * Checkouts quotes and buys it on the store's own checkout, exactly like a
 * Channel3 offer. The shelf never prices a checkout itself.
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
import { isCurrency, moneyFromUnits, type Money } from '../../core/money.ts';
import { crossmintItemId, CROSSMINT_MERCHANT } from '../crossmint/adapter.ts';
import type { ShopifyCatalogClient, ShopifyMoney, ShopifyProduct, ShopifyVariant } from './catalog.ts';

export const SHOPIFY_MERCHANT = 'shopify';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The store page a variant is bought on: its product link, or the checkout permalink. */
function variantUrl(variant: ShopifyVariant): string {
  const raw = text(variant?.url) || text(variant?.checkout_url);
  if (raw === '') return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/** Prices arrive in minor units; only the currencies Bailey can quote are kept. */
function moneyOf(value: ShopifyMoney | undefined): Money | null {
  const amount = value?.amount;
  const currency = text(value?.currency).toUpperCase();
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  if (!isCurrency(currency) || currency === 'USDC') return null;
  try {
    return moneyFromUnits(Math.round(amount), currency);
  } catch {
    return null;
  }
}

function variantPrice(variant: ShopifyVariant, product: ShopifyProduct): Money | null {
  return moneyOf(variant?.price) ?? moneyOf(product?.price_range?.min);
}

/**
 * The variant a person would buy: available first, then the cheapest in the
 * preferred currency (dollars when offered, naira otherwise), never comparing
 * amounts across currencies.
 */
function bestVariant(product: ShopifyProduct): { url: string; price: Money; variant: ShopifyVariant } | null {
  const candidates: Array<{ url: string; price: Money; variant: ShopifyVariant; available: boolean }> = [];
  for (const variant of product?.variants ?? []) {
    const url = variantUrl(variant);
    if (url === '') continue;
    const price = variantPrice(variant, product);
    if (price === null) continue;
    candidates.push({ url, price, variant, available: variant?.availability?.available !== false });
  }
  if (candidates.length === 0) return null;
  const available = candidates.filter((candidate) => candidate.available);
  const pool = available.length > 0 ? available : candidates;
  const preferredCurrency = pool.some((candidate) => candidate.price.currency === 'USD')
    ? 'USD'
    : pool.some((candidate) => candidate.price.currency === 'NGN')
      ? 'NGN'
      : pool[0]!.price.currency;
  const preferred = pool
    .filter((candidate) => candidate.price.currency === preferredCurrency)
    .reduce((best, candidate) => (candidate.price.units < best.price.units ? candidate : best));
  return { url: preferred.url, price: preferred.price, variant: preferred.variant };
}

export function shopifyItem(product: ShopifyProduct): SearchItem | null {
  const best = bestVariant(product);
  if (best === null) return null;
  let id: string;
  try {
    id = crossmintItemId(best.url);
  } catch {
    return null;
  }
  const title = text(product?.title) || text(best.variant?.title) || 'Product';
  const image = (product?.media ?? []).map((entry) => text(entry?.url)).find((url) => url !== '') ?? '';
  return {
    id,
    merchant: CROSSMINT_MERCHANT,
    title,
    price: best.price,
    image,
    url: best.url,
  };
}

function variantsOf(product: ShopifyProduct, price: Money): readonly Variant[] {
  const options = product?.options;
  if (!Array.isArray(options)) return [];
  const variants: Variant[] = [];
  for (const option of options) {
    for (const value of option?.values ?? []) {
      const label = text(value?.label);
      if (label === '') continue;
      const name = text(option?.name);
      // A variant names a style, not a store URL: the id carries no merchant
      // prefix, so the checkout still asks for the style and the chip stays
      // informational.
      variants.push({
        id: `${encodeURIComponent(name || 'style')}=${encodeURIComponent(label)}`,
        title: name ? `${name}: ${label}` : label,
        price,
        available: true,
      });
    }
  }
  return variants;
}

export interface ShopifyCatalogAdapterOptions {
  readonly client: ShopifyCatalogClient;
}

export class ShopifyCatalogAdapter implements MerchantAdapter {
  readonly id = SHOPIFY_MERCHANT;
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails = ['card_vault'] as const;
  readonly allowlist: readonly string[] = [];
  readonly baskets = false;
  readonly #client: ShopifyCatalogClient;
  /** Products seen in recent searches, by store url, so an item read needs no shopper context. */
  readonly #products = new Map<string, ShopifyProduct>();

  constructor(options: ShopifyCatalogAdapterOptions) {
    this.#client = options.client;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const limit = Math.min(Math.max(input.limit || 10, 1), 30);
    const products = await this.#client.search({
      query: input.query,
      limit,
      ...(context.country ? { country: context.country } : {}),
      ...(context.currency ? { currency: context.currency } : {}),
    });
    for (const product of products) {
      for (const variant of product?.variants ?? []) {
        const url = variantUrl(variant);
        if (url !== '') this.#products.set(url, product);
      }
    }
    if (this.#products.size > 2000) {
      const oldest = this.#products.keys().next().value;
      if (oldest !== undefined) this.#products.delete(oldest);
    }
    const seen = new Set<string>();
    const items: SearchItem[] = [];
    for (const product of products) {
      const item = shopifyItem(product);
      if (item === null || seen.has(item.url)) continue;
      seen.add(item.url);
      items.push(item);
      if (items.length >= limit) break;
    }
    return {
      items,
      cached: false,
      ...(items.length === 0
        ? { note: 'Nothing on the Shopify catalog matched in a price Bailey can quote; try a product word the store would use, or a different store.' }
        : {}),
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const url = id.startsWith('crossmint:') ? id.slice('crossmint:'.length) : id;
    const product = this.#products.get(url);
    if (!product) {
      throw new CommerceError('not_found', 'this product is not on the shelf from a recent search; search for it again', { url });
    }
    const mapped = shopifyItem(product);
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
