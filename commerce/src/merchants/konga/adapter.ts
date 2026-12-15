/**
 * Konga: the store that sells to the whole country.
 *
 * Supermart delivers inside Lagos and says so; Konga ships nationwide, which is
 * what a person outside Lagos needs. Its catalogue only exists after the page has
 * drawn itself, so every read here is a browser run — no price is ever guessed, and
 * the product page is what states it.
 *
 * Handoff is the only mode. Konga's checkout sits behind a login and a one-time
 * code, so the person finishes the order there with their own account and their own
 * money; this service finds the item, states the price, and hands them the page.
 */
import type {
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchCache,
  SearchInput,
  SearchResult,
  StartOrderRequest,
  Variant,
} from '../../core/merchant.ts';
import { MemorySearchCache } from '../../core/merchant.ts';
import { CommerceError } from '../../core/errors.ts';
import { addMoney } from '../../core/money.ts';
import { hashTerms } from '../../core/ids.ts';
import type { BrowserProvider, RunContext } from '../../browser/session.ts';
import {
  KONGA_ORIGIN,
  challengeFrom,
  kongaItemId,
  kongaProductPath,
  parseCard,
  parseProduct,
  type KongaCard,
  type PageInspection,
  type RawCard,
  type RawProduct,
} from './parse.ts';

export interface KongaOptions {
  readonly provider: BrowserProvider;
  /** Store origin. Tests point this at a local fixture store. */
  readonly origin?: string;
  readonly cache?: SearchCache;
  readonly cacheTtlSeconds?: number;
  readonly quoteTtlSeconds?: number;
  /** How long a results page gets to draw its products before it counts as not answering. */
  readonly readTimeoutMs?: number;
  /** How long a product page gets: Konga's panel has been measured at 53 seconds. */
  readonly productTimeoutMs?: number;
  readonly now?: () => number;
}

const DEFAULT_CACHE_TTL_SECONDS = 900;
const DEFAULT_QUOTE_TTL_SECONDS = 90;
const DEFAULT_READ_TIMEOUT_MS = 25_000;
const DEFAULT_PRODUCT_TIMEOUT_MS = 75_000;
const MAX_QUANTITY = 10;

/** Every card on the results page, as it was drawn. */
function readCards(): RawCard[] {
  return Array.from(document.querySelectorAll('a[data-test-id="product-card"]')).map((node) => ({
    href: node.getAttribute('href') ?? '',
    sku: node.getAttribute('data-test-product-sku') ?? '',
    text: (node as HTMLElement).innerText ?? node.textContent ?? '',
    image: node.querySelector('img')?.getAttribute('src') ?? '',
  }));
}

/** What a results page was, when it drew no products. */
function inspectSearch(): PageInspection {
  return {
    url: location.href,
    title: document.title,
    cards: document.querySelectorAll('a[data-test-id="product-card"]').length,
    challenge: /just a moment|attention required|access denied|verify you are human/i.test(document.title)
      ? document.title.toLowerCase()
      : null,
  };
}

/** What a product page states about itself. */
function readProduct(): RawProduct {
  const name = (document.querySelector('[data-test-id="pdp-product-name"]')?.textContent ?? '').trim();
  const all = document.body.innerText ?? '';
  // Prices are read from the product's own part of the page: the first amount after
  // the name is the price, the next is the was-price, and recommendation cards sit
  // further down.
  const from = name === '' ? -1 : all.indexOf(name);
  const text = from >= 0 ? all.slice(from) : all;
  return {
    title: document.title,
    name,
    prices: Array.from(text.matchAll(/₦\s?([\d,]+(?:\.\d+)?)/g)).map((match) => String(match[1])).slice(0, 4),
    buttons: Array.from(document.querySelectorAll('button')).map((button) => ({
      text: (button.textContent ?? '').trim(),
      disabled: button.disabled === true,
    })),
    delivery: (text.match(/(?:same day delivery|next day delivery|delivery available)[^\n]{0,80}/i) ?? [''])[0] ?? '',
    image: document.querySelector('img[src*="contentservice"]')?.getAttribute('src') ?? '',
    outOfStock: /out of stock|currently unavailable/i.test(text),
  };
}

export class KongaAdapter implements MerchantAdapter {
  readonly id = 'konga';
  readonly modes: readonly OrderMode[] = ['handoff'];
  /** Nothing is paid through us: the person pays Konga on Konga's own page. */
  readonly rails: readonly MerchantRailId[] = [];
  readonly allowlist: readonly string[] = ['www.konga.com', 'konga.com'];
  readonly #provider: BrowserProvider;
  readonly #origin: string;
  readonly #cache: SearchCache;
  readonly #cacheTtl: number;
  readonly #quoteTtl: number;
  readonly #readTimeout: number;
  readonly #productTimeout: number;
  readonly #now: () => number;

  constructor(options: KongaOptions) {
    this.#provider = options.provider;
    this.#origin = (options.origin ?? KONGA_ORIGIN).replace(/\/$/, '');
    this.#cache = options.cache ?? new MemorySearchCache();
    this.#cacheTtl = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    this.#quoteTtl = options.quoteTtlSeconds ?? DEFAULT_QUOTE_TTL_SECONDS;
    this.#readTimeout = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.#productTimeout = options.productTimeoutMs ?? DEFAULT_PRODUCT_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  #scope(context: MerchantContext): RunContext {
    return {
      userId: context.userId,
      city: context.city,
      device: context.device,
      coordinates: context.coordinates,
      allowlist: this.allowlist,
    };
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const key = `konga|${input.query.trim().toLowerCase()}|${input.limit}|${context.city}`;
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const limit = Math.min(Math.max(input.limit, 1), 20);
    const seen: { page: PageInspection | null } = { page: null };
    const found = await this.#provider.run(this.#scope(context), async (run) => {
      await run.open(`${this.#origin}/search?search=${encodeURIComponent(input.query)}`);
      // The grid is drawn after the shell, and the cards fill in after that: a card
      // with no price on it yet is a skeleton, not a result. Waiting for a card that
      // states a price is waiting for the page to have answered, not a fixed sleep.
      const drew = await run.page
        .waitForFunction(
          () =>
            Array.from(document.querySelectorAll('a[data-test-id="product-card"]')).some((card) =>
              /₦\s?[\d,]/.test((card as HTMLElement).innerText ?? ''),
            ),
          undefined,
          { timeout: this.#readTimeout },
        )
        .then(() => true)
        .catch(() => false);
      if (!drew) {
        seen.page = (await run.page.evaluate(inspectSearch)) as PageInspection;
        await run.audit('search_empty', { query: input.query, observed: seen.page });
        return [];
      }
      const cards = (await run.page.evaluate(readCards)) as RawCard[];
      return cards.map(parseCard).filter((card): card is KongaCard => card !== null).slice(0, limit);
    });
    if (found.length === 0) {
      const inspected = seen.page;
      const evidence = {
        query: input.query,
        observed_url: inspected?.url ?? null,
        observed_title: inspected?.title ?? null,
        product_cards: inspected?.cards ?? 0,
      };
      // A bot challenge is the store refusing us, not an empty shelf.
      if (inspected?.challenge) {
        throw new CommerceError('merchant_blocked', 'the store answered with a bot challenge instead of a catalog', {
          ...evidence,
          challenge: inspected.challenge,
        });
      }
      // Cards on the page but nothing readable means the markup moved, which is a
      // different failure from a search the store genuinely had no answer for.
      if ((inspected?.cards ?? 0) > 0) {
        throw new CommerceError('merchant_unsupported', "the store's catalog markup changed; the page served cards the adapter could not read", evidence);
      }
      throw new CommerceError('not_found', 'the store returned no matching products', evidence);
    }
    const result: SearchResult = {
      items: found.map((card) => ({
        id: card.id,
        merchant: this.id,
        title: card.title,
        price: card.price,
        image: card.image,
        url: card.url,
      })),
      cached: false,
    };
    this.#cache.set(key, result, this.#cacheTtl);
    return result;
  }

  async #openProduct(itemId: string, context: MerchantContext) {
    const path = kongaProductPath(itemId);
    return this.#provider.run(this.#scope(context), async (run) => {
      await run.open(`${this.#origin}${path}`);
      // Konga draws the product panel after the shell, and until it has, the title is
      // a generic "Product Details" and the price is absent. The panel's own name is
      // the signal that the page has answered; a price beside a buy control is the
      // fallback for a page that has no panel.
      const drew = await run.page
        .waitForFunction(
          () =>
            document.querySelector('[data-test-id="pdp-product-name"], [data-test-id="pdp-add-to-cart"]') !== null ||
            (/₦/.test(document.body.innerText) &&
              Array.from(document.querySelectorAll('button')).some((button) => /add to cart|buy now/i.test(button.textContent ?? ''))),
          undefined,
          { timeout: this.#productTimeout },
        )
        .then(() => true)
        .catch(() => false);
      if (!drew) {
        const observed = (await run.page.evaluate(inspectSearch)) as PageInspection;
        await run.audit('product_unreadable', { item: itemId, observed });
        if (observed.challenge) {
          throw new CommerceError('merchant_blocked', 'the store answered with a bot challenge instead of a product page', {
            observed_url: observed.url,
            challenge: observed.challenge,
          });
        }
        throw new CommerceError('store_unavailable', 'this Konga page did not state a price');
      }
      const product = parseProduct((await run.page.evaluate(readProduct)) as RawProduct, itemId, this.#origin);
      await run.audit('product_read', { item: itemId, price: product.price.units, available: product.available });
      return product;
    });
  }

  async item(id: string, context: MerchantContext): Promise<ItemDetail> {
    const product = await this.#openProduct(id, context);
    // Konga states size and colour choices on the page, but choosing one changes the
    // sku and the price; a handoff leaves that choice to the person on Konga.
    const variants: readonly Variant[] = [];
    return {
      id: product.id,
      merchant: this.id,
      title: product.title,
      price: product.price,
      image: product.image,
      url: product.url,
      variants,
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    if (request.mode !== 'handoff') {
      throw new CommerceError(
        'merchant_unsupported',
        'Konga orders are completed on Konga; this service hands them over, it does not place them',
      );
    }
    if (!Number.isInteger(request.quantity) || request.quantity < 1 || request.quantity > MAX_QUANTITY) {
      throw new CommerceError('invalid_input', `quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
    }
    const product = await this.#openProduct(request.itemId, context);
    if (!product.available) {
      throw new CommerceError('merchant_unsupported', `${product.title} cannot be bought on Konga right now`);
    }
    const zero = { currency: product.price.currency, units: 0 };
    const subtotal = addMoney(product.price, { currency: product.price.currency, units: product.price.units * (request.quantity - 1) });
    const target =
      request.delivery.type === 'address'
        ? {
            summary: `${request.delivery.address.city}, ${request.delivery.address.state}`,
            targetHash: hashTerms(request.delivery.address),
          }
        : {
            summary: `${request.delivery.coordinates.latitude.toFixed(4)}, ${request.delivery.coordinates.longitude.toFixed(4)}`,
            targetHash: hashTerms(request.delivery.coordinates),
          };
    const now = this.#now();
    return {
      merchant: this.id,
      itemId: request.itemId,
      title: product.title,
      quantity: request.quantity,
      unitPrice: product.price,
      subtotal,
      // Konga prices delivery at its own checkout, where it knows the address.
      fees: { delivery: zero, service: zero, other: [] },
      total: subtotal,
      totalIsFinal: false,
      paymentMethod: 'merchant_checkout',
      mode: 'handoff',
      delivery: target,
      createdAt: now,
      expiresAt: now + this.#quoteTtl * 1000,
    };
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    // A handoff order has no Konga-side number until the person completes it, so the
    // id is this service's own name for the terms it handed over.
    return {
      merchantOrderId: `handoff_${hashTerms(request.terms).slice(0, 20)}`,
      url: `${this.#origin}${kongaProductPath(request.terms.itemId)}`,
    };
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    // Nothing on Konga's side is ours to read: the person's own account holds the order.
    return null;
  }
}

/** The id-shaped helper the resolver uses when a link is pasted rather than searched. */
export function kongaItemFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith('/product/')) return null;
    return kongaItemId(parsed.pathname.slice('/product/'.length));
  } catch {
    return null;
  }
}
