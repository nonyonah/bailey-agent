/**
 * Konga: the store that sells to the whole country.
 *
 * Supermart delivers inside Lagos and says so; Konga ships nationwide, which is
 * what a person outside Lagos needs. Its catalogue only exists after the page has
 * drawn itself, so every read here is a browser run — no price is ever guessed, and
 * the product page is what states it.
 *
 * Handoff only: Bailey shops, signs in with the session the person linked, fills
 * the cart and hands the cart to the person to pay on Konga's own page. Konga
 * keeps a cart only for a signed-in account, so a run without a linked session is
 * a login handoff, never a guess.
 */
import type {
  ItemDetail,
  LinkedSession,
  LoginHandoff,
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
import type { BrowserProvider, Run, RunContext } from '../../browser/session.ts';
import type { CardCheckoutResult } from '../../payments/cardcheckout.ts';
import type { CardVault } from '../../payments/vault.ts';
import type { StoredOrder } from '../../core/store.ts';
import { KongaWebApi } from './webapi.ts';
import {
  KONGA_ORIGIN,
  kongaItemId,
  kongaProductPath,
  kongaSkuOf,
  parseCard,
  parseCart,
  parseProduct,
  type KongaCard,
  type KongaProduct,
  type PageInspection,
  type RawCard,
  type RawCart,
  type RawProduct,
} from './parse.ts';

export interface KongaOptions {
  readonly provider: BrowserProvider;
  /** The store's own two surfaces; tests pass one, production builds the default. */
  readonly api?: KongaWebApi;
  /** Store origin. Tests point this at a local fixture store. */
  readonly origin?: string;
  readonly cache?: SearchCache;
  readonly cacheTtlSeconds?: number;
  readonly quoteTtlSeconds?: number;
  /** How long a results page gets to draw its products before it counts as not answering. */
  readonly readTimeoutMs?: number;
  /** How long a product page gets: Konga's panel has been measured at 53 seconds. */
  readonly productTimeoutMs?: number;
  /** How long a linked session is kept, when sessions are enabled. */
  readonly sessionTtlSeconds?: number;
  readonly now?: () => number;
}

const DEFAULT_CACHE_TTL_SECONDS = 900;
const DEFAULT_QUOTE_TTL_SECONDS = 90;
const DEFAULT_READ_TIMEOUT_MS = 25_000;
const DEFAULT_PRODUCT_TIMEOUT_MS = 75_000;
const DEFAULT_SESSION_TTL_SECONDS = 43_200;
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

/** What the cart page states, as the page drew it. */
function readCart(): RawCart {
  const text = (document.body.innerText ?? '').replace(/\s+/g, ' ').trim();
  return { text, empty: /your cart is empty|cart is empty|no items in your cart/i.test(text) };
}

export class KongaAdapter implements MerchantAdapter {
  readonly id = 'konga';
  readonly modes: readonly OrderMode[] = ['handoff'];
  /** Konga takes the payment on its own checkout; no processor holds a charge for it. */
  readonly rails: readonly MerchantRailId[] = ['bank_transfer'];
  readonly allowlist: readonly string[] = ['www.konga.com', 'konga.com'];
  readonly #provider: BrowserProvider;
  readonly #injectedApi: KongaWebApi | undefined;
  readonly #origin: string;
  readonly #cache: SearchCache;
  readonly #cacheTtl: number;
  readonly #quoteTtl: number;
  readonly #readTimeout: number;
  readonly #productTimeout: number;
  readonly #sessionTtl: number;
  readonly #now: () => number;
  #web: KongaWebApi | undefined;

  constructor(options: KongaOptions) {
    this.#provider = options.provider;
    this.#injectedApi = options.api;
    this.#origin = (options.origin ?? KONGA_ORIGIN).replace(/\/$/, '');
    this.#cache = options.cache ?? new MemorySearchCache();
    this.#cacheTtl = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    this.#quoteTtl = options.quoteTtlSeconds ?? DEFAULT_QUOTE_TTL_SECONDS;
    this.#readTimeout = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.#productTimeout = options.productTimeoutMs ?? DEFAULT_PRODUCT_TIMEOUT_MS;
    this.#sessionTtl = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.#now = options.now ?? (() => Date.now());
  }

  #api(): KongaWebApi {
    // The store's own origin, so a fixture store answers the API the way it answers
    // the browser, and a deployment asks www.konga.com and api.konga.com.
    this.#web ??= this.#injectedApi ?? new KongaWebApi({
      webOrigin: this.#origin,
      ...(this.#origin === KONGA_ORIGIN ? {} : { apiOrigin: this.#origin }),
    });
    return this.#web;
  }

  #scope(context: MerchantContext, saveSession = false): RunContext {
    return {
      userId: context.userId,
      city: context.city,
      device: context.device,
      coordinates: context.coordinates,
      allowlist: this.allowlist,
      saveSession,
    };
  }

  /**
   * The card run may follow Konga onto the processor it opens. Search and quote
   * stay on Konga's own hosts; only this payment step is allowed to leave them.
   */
  #cardScope(context: MerchantContext): RunContext {
    return {
      ...this.#scope(context, true),
      allowlist: [
        ...this.allowlist,
        'checkout.paystack.com',
        'paystack.com',
        'standard.paystack.co',
        'js.paystack.co',
        'checkout.flutterwave.com',
        'flutterwave.com',
      ],
    };
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const key = `konga|${input.query.trim().toLowerCase()}|${input.limit}|${context.city}`;
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const limit = Math.min(Math.max(input.limit, 1), 20);
    // The search page renders its own product list into the payload, so the same
    // answer a browser would read arrives in one GET. A store that answers nothing
    // this way falls through to the page, which stays the authority on the markup.
    const listed = await this.#api().search(input.query, limit).catch(() => []);
    const items = listed.flatMap((product) =>
      product.price === null
        ? []
        : [
            {
              id: kongaItemId(product.url),
              merchant: this.id,
              title: product.brand !== '' && !product.name.toLowerCase().includes(product.brand.toLowerCase())
                ? `${product.brand} ${product.name}`
                : product.name,
              price: product.price,
              image: product.image,
              url: product.url,
            },
          ],
    );
    if (items.length > 0) {
      const result: SearchResult = { items, cached: false };
      this.#cache.set(key, result, this.#cacheTtl);
      return result;
    }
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

  /** The product page, read inside a run the caller already opened. */
  async #readProductIn(run: Run, itemId: string) {
    await run.open(`${this.#origin}${kongaProductPath(itemId)}`);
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
      // The drawn page stated no product panel. Ask the store's own product
      // field — the same one the page fetches for itself — before giving up: a
      // listing whose page never draws can still be on the shelf.
      const sku = kongaSkuOf(itemId);
      if (sku !== null) {
        const listed = await this.#api().product(sku).catch(() => undefined);
        if (listed === null) {
          throw new CommerceError('not_found', 'this Konga listing is no longer on the store', {
            item: itemId,
            say_this: 'This Konga listing is no longer on the store. Search Konga again for another listing; do not quote a price for it.',
            ask: 'This Konga listing is no longer on the store. Search Konga again for another listing.',
          });
        }
        if (listed !== undefined && listed.price !== null) {
          const product: KongaProduct = {
            id: itemId,
            title: listed.name,
            price: listed.price,
            wasPrice: null,
            image: listed.image,
            url: listed.url,
            available: listed.inStock,
            delivery: null,
          };
          await run.audit('product_read_api', { item: itemId, price: product.price.units, available: product.available });
          return product;
        }
      }
      throw new CommerceError('store_unavailable', 'this Konga page did not state a price');
    }
    const product = parseProduct((await run.page.evaluate(readProduct)) as RawProduct, itemId, this.#origin);
    await run.audit('product_read', { item: itemId, price: product.price.units, available: product.available });
    return product;
  }

  async #openProduct(itemId: string, context: MerchantContext) {
    return this.#provider.run(this.#scope(context), (run) => this.#readProductIn(run, itemId));
  }

  /**
   * A handoff price from the store's product field, or null when that call did
   * not state one. A listing the store says is gone is refused here, so a quote
   * does not sit through a page that will never draw.
   */
  async #handoffFromApi(itemId: string): Promise<KongaProduct | null> {
    const sku = kongaSkuOf(itemId);
    if (sku === null) return null;
    const listed = await this.#api().product(sku).catch(() => undefined);
    if (listed === null) {
      throw new CommerceError('not_found', 'this Konga listing is no longer on the store', {
        item: itemId,
        say_this: 'This Konga listing is no longer on the store. Search Konga again for another listing; do not quote a price for it.',
        ask: 'This Konga listing is no longer on the store. Search Konga again for another listing.',
      });
    }
    if (listed === undefined || listed.price === null) return null;
    return {
      id: itemId,
      title: listed.name,
      price: listed.price,
      wasPrice: null,
      image: listed.image,
      url: listed.url,
      available: listed.inStock,
      delivery: null,
    };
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

  /** Put the item in the cart the person's own session keeps, at the quantity asked. */
  async #fillCart(run: Run, itemId: string, quantity: number) {
    const product = await this.#readProductIn(run, itemId);
    if (quantity > 1) {
      const plus = run.page.locator('[data-test-id="pdp-qty-increase"]').first();
      if ((await plus.count().catch(() => 0)) === 0) {
        throw new CommerceError('merchant_unsupported', 'the store does not expose a quantity control on this product');
      }
      for (let step = 1; step < quantity; step += 1) await plus.click({ timeout: 5_000 });
      await run.page.waitForTimeout(800);
    }
    const add = run.page.locator('[data-test-id="pdp-add-to-cart"], button:has-text("Add to Cart")').first();
    if ((await add.count().catch(() => 0)) === 0) {
      throw new CommerceError('merchant_unsupported', 'this product has no add-to-cart control');
    }
    await add.click({ timeout: 10_000 });
    // Konga writes the cart over GraphQL; navigating immediately can beat the write.
    await run.page.waitForTimeout(3_000);
    await run.audit('cart_item_added', { item: itemId, quantity });
    return product;
  }

  /** The cart page, once it has drawn either items or the empty state. */
  async #readCartPage(run: Run): Promise<RawCart> {
    await run.open(`${this.#origin}/cart`);
    await run.page
      .waitForFunction(() => /₦|cart is empty/i.test(document.body.innerText ?? ''), undefined, { timeout: this.#readTimeout })
      .catch(() => undefined);
    const raw = (await run.page.evaluate(readCart)) as RawCart;
    await run.audit('cart_read', { empty: raw.empty });
    return raw;
  }

  /**
   * The basket priced by the store's own cart.
   *
   * Konga keeps a cart for a guest, so a price needs no account and no page: the
   * cart states the subtotal and the total it adds up to. Delivery is priced at the
   * store's own checkout, where it knows the address, so the total is a floor.
   */
  async #priceOnApi(
    request: QuoteRequest,
    base: Pick<QuoteTerms, 'merchant' | 'itemId' | 'quantity' | 'delivery' | 'createdAt' | 'expiresAt'>,
  ): Promise<QuoteTerms | null> {
    const sku = kongaSkuOf(request.itemId);
    if (sku === null) return null;
    const cart = await this.#api().addToCart({ sku, quantity: request.quantity });
    const subtotal = cart.subtotal;
    if (subtotal === null) return null;
    const line = cart.items.find((entry) => entry.sku === sku);
    const zero = { currency: subtotal.currency, units: 0 };
    return {
      ...base,
      title: line?.name ?? `Konga item ${sku}`,
      unitPrice: line?.price ?? { currency: subtotal.currency, units: Math.max(1, Math.round(subtotal.units / request.quantity)) },
      subtotal,
      fees: { delivery: zero, service: zero, other: [] },
      total: cart.total ?? subtotal,
      totalIsFinal: false,
      // The vault card pays this at the store's own checkout, through its card step.
      paymentMethod: 'merchant_checkout',
      mode: 'handoff',
    };
  }

  #loginRequired(detail: string, context?: MerchantContext): CommerceError {
    const handoff = this.loginHandoff();
    return new CommerceError('approval_required', detail, {
      login_required: true,
      needs: 'signin',
      merchant: 'konga',
      ...(context === undefined
        ? {}
        : { user_ref_hash: context.userId, city: context.city, device: context.device }),
      ask: 'Konga will not take payment until they are signed in. Ask which email or phone Konga should use, and type only that. Send the sign-in link as its own message. They enter the password or code on that link. Never ask for a password, PIN or code in chat, and never invent the email or phone.',
      login_url: handoff.url,
      reconnect_url: handoff.url,
      signin: { tool: 'bailey_browse', open: handoff.url, then: 'signin', finish: 'signin_finish' },
    });
  }

  async quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    if (!Number.isInteger(request.quantity) || request.quantity < 1 || request.quantity > MAX_QUANTITY) {
      throw new CommerceError('invalid_input', `quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
    }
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
    const base = {
      merchant: this.id,
      itemId: request.itemId,
      quantity: request.quantity,
      delivery: target,
      createdAt: now,
      expiresAt: now + this.#quoteTtl * 1000,
    };

    if (request.mode === 'handoff') {
      // The product page can take longer than the queue will wait, and a listing
      // whose panel never draws still has a price on the store's own product
      // field — the same one search already read. Ask that first. The page is
      // only the fallback when that field has no price.
      const product = (await this.#handoffFromApi(request.itemId)) ?? (await this.#openProduct(request.itemId, context));
      if (!product.available) {
        throw new CommerceError('merchant_unsupported', `${product.title} cannot be bought on Konga right now`);
      }
      const zero = { currency: product.price.currency, units: 0 };
      const subtotal = addMoney(product.price, {
        currency: product.price.currency,
        units: product.price.units * (request.quantity - 1),
      });
      return {
        ...base,
        title: product.title,
        unitPrice: product.price,
        subtotal,
        // Konga prices delivery at its own checkout, where it knows the address.
        fees: { delivery: zero, service: zero, other: [] },
        total: subtotal,
        totalIsFinal: false,
        paymentMethod: 'merchant_checkout',
        mode: 'handoff',
      };
    }

    // The store's own cart prices the basket in one call and keeps it for a guest,
    // so the quote is that cart's own total; the page is the fallback for a store
    // that will not keep a cart without an account.
    const priced = await this.#priceOnApi(request, base).catch(() => null);
    if (priced !== null) return priced;

    return this.#provider.run(this.#scope(context, true), async (run) => {
      const product = await this.#fillCart(run, request.itemId, request.quantity);
      const cart = await this.#readCartPage(run);
      if (cart.empty) {
        // Konga keeps a cart only for an account, so an empty cart after adding is
        // the store asking who the person is — not a price we may invent.
        throw this.#loginRequired('Konga keeps a cart only for a signed-in account; the person signs in and links that session', context);
      }
      const read = parseCart(cart);
      if (read.total === null) {
        throw new CommerceError('store_unavailable', 'the cart did not state a total', { observed: cart.text.slice(0, 300) });
      }
      // The unit price is the product page's own, and the subtotal is the cart's when
      // it states one; a cart that states neither is refused above.
      const unitPrice = product.price;
      const subtotal = read.subtotal ?? addMoney(unitPrice, {
        currency: unitPrice.currency,
        units: unitPrice.units * (request.quantity - 1),
      });
      const delivery = read.delivery ?? { currency: read.total.currency, units: 0 };
      const terms: QuoteTerms = {
        ...base,
        title: product.title,
        unitPrice,
        subtotal,
        fees: { delivery, service: { currency: read.total.currency, units: 0 }, other: [] },
        total: read.total,
        // Final only when the cart stated both the delivery and the total it adds to.
        totalIsFinal: read.delivery !== null,
        // The vault card pays this at the store's own checkout, through its card step.
        paymentMethod: 'merchant_checkout',
        mode: 'handoff',
      };
      await run.audit('quote_read', { total: terms.total.units, final: terms.totalIsFinal });
      await run.saveSession(this.#sessionTtl);
      return terms;
    });
  }

  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    if (request.terms.mode === 'handoff') {
      // The person completes on Konga's own page: the cart is filled in their
      // own signed-in session and they pay there. A guest cart on the server is
      // not theirs — opening /cart on their phone would show an empty cart — so
      // without a linked session this is a login handoff, never a guest cart.
      return this.#provider.run(this.#scope(context, true), async (run) => {
        if (!run.signedIn) {
          throw this.#loginRequired('Konga keeps a cart only for a signed-in account; the person signs in and links that session', context);
        }
        await this.#fillCart(run, request.terms.itemId, request.terms.quantity);
        const cart = await this.#readCartPage(run);
        if (cart.empty) {
          throw this.#loginRequired('the Konga session is no longer signed in; the person signs in again and links that session', context);
        }
        await run.saveSession(this.#sessionTtl);
        await run.audit('cart_handed', { item: request.terms.itemId, quantity: request.terms.quantity });
        return {
          merchantOrderId: `cart_${hashTerms(request.terms).slice(0, 20)}`,
          url: `${this.#origin}/cart`,
        };
      });
    }
    return this.#provider.run(this.#scope(context, true), async (run) => {
      const url = await this.#reachCheckout(run, undefined, context);
      await run.saveSession(this.#sessionTtl);
      return { merchantOrderId: `browser_${hashTerms(request.terms).slice(0, 20)}`, url };
    });
  }

  /**
   * The checkout page, reached from the cart the person's session holds.
   *
   * Konga keeps a cart only for an account, so an empty cart here is the store
   * asking who the person is; a cart that has been emptied since the quote is
   * filled again from the item the order names.
   */
  async #reachCheckout(run: Run, item?: { readonly id: string; readonly quantity: number }, context?: MerchantContext): Promise<string> {
    let cart = await this.#readCartPage(run);
    if (cart.empty && item !== undefined) {
      await this.#fillCart(run, item.id, item.quantity);
      cart = await this.#readCartPage(run);
    }
    if (cart.empty) {
      throw this.#loginRequired('the saved cart is empty; the person signs in and links that session', context);
    }
    const checkout = run.page
      .locator('[data-test-id="cart-checkout"], button:has-text("Proceed to Checkout"), button:has-text("Checkout"), a:has-text("Checkout")')
      .first();
    if ((await checkout.count().catch(() => 0)) === 0) {
      throw new CommerceError('merchant_unsupported', 'the cart has no checkout control');
    }
    await checkout.click({ timeout: 10_000 });
    await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await run.page.waitForTimeout(2_000);
    const landing = new URL(run.page.url());
    if (/\/login|\/account\/login|\/signin/i.test(landing.pathname)) {
      throw this.#loginRequired('the store needs a signed-in session before checkout', context);
    }
    await run.audit('checkout_reached', { observed_url: run.page.url() });
    return run.page.url();
  }

  /**
   * Open Konga's card step and hand back the page the person pays on.
   *
   * Used when the issued-card vault is off: nothing is filled and nothing is
   * charged. A processor that opens in its own page is the link; otherwise the
   * checkout itself is, and the person finishes it there.
   */
  async handPayment(
    order: StoredOrder,
    context: MerchantContext,
    item?: { readonly id: string; readonly quantity: number },
  ): Promise<{ url: string }> {
    return this.#provider.run(this.#cardScope(context), async (run) => {
      const checkout = order.checkoutUrl ?? (await this.#reachCheckout(run, item, context));
      if (order.checkoutUrl) await run.open(checkout);
      const cardOption = run.page
        .getByRole('button', { name: /pay with card|card payment|debit.{0,3}credit card/i })
        .first();
      if ((await cardOption.count().catch(() => 0)) > 0) {
        await cardOption.click({ timeout: 5_000 }).catch(() => undefined);
        await run.page.waitForTimeout(1_000);
      }
      const pay = run.page
        .getByRole('button', { name: /pay now|place order|complete order|make payment|confirm order/i })
        .first();
      const popup = run.page.waitForEvent('popup', { timeout: 6_000 }).catch(() => null);
      if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 8_000 }).catch(() => undefined);
      const opened = await popup;
      const landed = opened?.url() || run.page.url();
      if (!landed || landed === 'about:blank') {
        throw new CommerceError('store_unavailable', 'the checkout did not open a payment page');
      }
      await run.audit('card_page_handed', { observed_url: landed });
      return { url: landed };
    });
  }

  /**
   * Konga is paid by the person on Konga's own page: the cart is filled in their
   * signed-in session and they pay there. The card vault never types a card into
   * Konga's checkout, so this path is refused rather than driven.
   */
  async payByCard(
    _order: StoredOrder,
    _context: MerchantContext,
    _vault: CardVault,
    _item?: { readonly id: string; readonly quantity: number },
  ): Promise<CardCheckoutResult> {
    throw new CommerceError('merchant_unsupported', 'Konga is paid by the person on its own page: fill the cart and send them the cart link to log in and pay there', {
      merchant: 'konga',
    });
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    // Nothing on Konga's side is ours to read: the person's own account holds the order.
    return null;
  }

  /**
   * The login handoff. Konga keeps a cart only for an account, so the person signs
   * in themselves. The password or code is typed on the sign-in link, never in
   * chat, and the browser state that produces is the only thing we keep.
   */
  loginHandoff(): LoginHandoff {
    return {
      url: `${this.#origin}/account/login`,
      instructions:
        'Open the login link, ask which email or phone Konga should use, and type only that. Send the sign-in link as its own message and let them enter the password or code there. Never send a password, PIN or one-time code in chat, and never invent the email or phone.',
    };
  }

  /**
   * Sign the person in to Konga with the details they typed on our own link.
   * The browser is ours; the password is typed straight into Konga's form and
   * never stored. A one-time code Konga asks for is answered on the same link.
   */
  async signIn(
    input: { readonly username: string; readonly password?: string; readonly code?: string; readonly resumeUrl?: string | null },
    context: MerchantContext,
  ): Promise<{ readonly signedIn: boolean; readonly needsCode: boolean; readonly resumeUrl: string | null }> {
    if (!this.#provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to sign in with');
    const resume = input.code !== undefined && input.resumeUrl ? input.resumeUrl : null;
    return this.#provider.run(this.#scope(context, true), async (run) => {
      await run.open(resume ?? `${this.#origin}/account/login`);
      await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
      const codeField = run.page.locator('input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[inputmode="numeric"][maxlength]').first();
      if (input.code !== undefined) {
        await codeField.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
        if ((await codeField.count().catch(() => 0)) === 0) {
          throw new CommerceError('invalid_input', 'Konga is not asking for a code on this page any more; open a fresh sign-in link');
        }
        await codeField.fill(input.code);
        const submit = run.page.getByRole('button', { name: /verify|continue|submit|confirm|login/i }).first();
        if ((await submit.count().catch(() => 0)) > 0) await submit.click({ timeout: 10_000 }).catch(() => undefined);
      } else {
        await run.page.locator('#username').waitFor({ state: 'visible', timeout: 30_000 });
        await run.page.locator('#username').fill(input.username);
        await run.page.locator('#password').fill(input.password ?? '');
        const login = run.page.getByRole('button', { name: /^login$/i }).first();
        await login.click({ timeout: 10_000 });
      }
      // Konga's login is a single-page app: the redirect or the form clearing can
      // take well over six seconds. Wait for the page to settle on one of the
      // outcomes — signed in, a one-time code asked for, or a stated error —
      // instead of guessing a sleep.
      await run.page
        .waitForFunction(
          () => {
            const path = location.pathname;
            const password = document.querySelector('input[type="password"]');
            const otp = document.querySelector(
              'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[inputmode="numeric"][maxlength]',
            );
            const error = /invalid|incorrect|wrong password|not recognised|not recognized|does not match|try again/i.test(
              document.body?.innerText ?? '',
            );
            return !/\/account\/login/i.test(path) || !password || Boolean(otp) || error;
          },
          undefined,
          { timeout: 30_000 },
        )
        .catch(() => undefined);
      const stillPassword = await run.page.locator('input[type="password"]').count().catch(() => 0);
      const codeVisible = await codeField.isVisible().catch(() => false);
      const needsCode = stillPassword === 0 && codeVisible;
      const signedIn = stillPassword === 0 && !needsCode && !/\/account\/login/i.test(run.page.url());
      if (signedIn) await run.saveSession(this.#sessionTtl, { signedIn: true });
      await run.audit('konga_signin', { signed_in: signedIn, needs_code: needsCode });
      return { signedIn, needsCode, resumeUrl: needsCode ? run.page.url() : null };
    });
  }

  async linkSession(state: unknown, context: MerchantContext): Promise<LinkedSession> {
    if (!this.#provider.link) throw new CommerceError('merchant_unsupported', 'this browser provider cannot keep a linked login');
    return this.#provider.link(this.#scope(context, true), state, this.#sessionTtl);
  }

  async unlinkSession(context: MerchantContext): Promise<boolean> {
    if (!this.#provider.unlink) return false;
    return this.#provider.unlink(this.#scope(context, true));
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
