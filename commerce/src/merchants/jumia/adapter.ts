/**
 * Jumia, first merchant. Handoff is the default: the person pays on Jumia's own
 * page, so the money never passes through us. Browser mode drives the same cart
 * but stops at checkout for the person to pay, because the card rail is a later
 * step.
 *
 * Every amount, title and delivery line below is read from Jumia's own page by
 * code. Nothing here composes a price.
 */
import type {
  ItemDetail,
  LinkedSession,
  LoginHandoff,
  MerchantAdapter,
  MerchantContext,
  MerchantRailId,
  MerchantOrderRef,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchCache,
  SearchInput,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import { MemorySearchCache } from '../../core/merchant.ts';
import type { CardConsent } from '../../core/consent.ts';
import { CommerceError } from '../../core/errors.ts';
import type { OrderStatus } from '../../core/order.ts';
import { addMoney, parseMoney } from '../../core/money.ts';
import { hashTerms } from '../../core/ids.ts';
import type { BrowserProvider, Run, RunContext } from '../../browser/session.ts';
import { extractCart, extractCatalog, extractOrders, extractProduct, inspectCatalog, type CatalogInspection } from './extract.ts';
import { jumiaProductId, parseNaira } from './price.ts';
import { affiliateLink, isAffiliableUrl, jforceFromEnv, type AffiliateConfig } from './affiliate.ts';
import { payByCard, type CardCheckoutResult } from '../../payments/cardcheckout.ts';
import type { CardVault } from '../../payments/vault.ts';
import type { StoredOrder } from '../../core/store.ts';

export interface JumiaOptions {
  readonly provider: BrowserProvider;
  /** Store origin. Tests point this at a local fixture store. */
  readonly origin?: string;
  readonly cache?: SearchCache;
  readonly cacheTtlSeconds?: number;
  readonly quoteTtlSeconds?: number;
  readonly screenshotsDir?: string;
  /** How long a browser run's session is kept, when sessions are enabled. */
  readonly sessionTtlSeconds?: number;
  /**
   * JForce tracking for the links a person is shown. Omitted, links are the plain
   * product pages and earn nothing.
   */
  readonly affiliate?: AffiliateConfig | null;
  readonly now?: () => number;
}

const DEFAULT_ORIGIN = 'https://www.jumia.com.ng';
const ITEM_PREFIX = 'jumia:';

/** The merchant's own words, mapped to the states the machine allows. */
export function mapMerchantStatus(text: string): OrderStatus | null {
  const value = text.trim().toLowerCase();
  if (!value) return null;
  if (/cancel|refund|fail|return/.test(value)) return 'failed';
  if (/shipped|delivered|completed/.test(value)) return 'shipped';
  if (/processing|placed|confirmed|preparing|packed/.test(value)) return 'placed';
  // "Awaiting payment", "pending" and anything unrecognised are not evidence.
  return null;
}


/** A first visit shows Jumia's cookie dialog over the page; dismiss it before clicking. */
async function dismissConsent(run: Run): Promise<void> {
  const reject = run.page.getByRole('button', { name: /reject optional cookies/i }).first();
  const accept = run.page.getByRole('button', { name: /accept all cookies/i }).first();
  const button = (await reject.count()) > 0 ? reject : (await accept.count()) > 0 ? accept : null;
  if (!button) return;
  const choice = button === reject ? 'reject_optional' : 'accept_all';
  // Choosing reloads the page, which destroys the current execution context.
  const settled = run.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
  await button.click({ timeout: 3_000 }).catch(() => undefined);
  await settled;
  await run.page.waitForTimeout(500);
  await run.audit('consent_dismissed', { choice });
}

export function jumiaItemId(url: string): string {
  return ITEM_PREFIX + Buffer.from(url, 'utf8').toString('base64url');
}

export function jumiaUrlFromItemId(id: string, host: string): string {
  if (!id.startsWith(ITEM_PREFIX)) throw new CommerceError('not_found', 'unknown item id');
  let url: string;
  try {
    url = Buffer.from(id.slice(ITEM_PREFIX.length), 'base64url').toString('utf8');
  } catch {
    throw new CommerceError('not_found', 'unknown item id');
  }
  jumiaProductId(url, host);
  return url;
}

export class JumiaAdapter implements MerchantAdapter {
  readonly id = 'jumia';
  readonly modes: readonly OrderMode[] = ['handoff'];
  /** Jumia takes the payment on its own checkout; no processor holds a charge for it. */
  readonly rails: readonly MerchantRailId[] = ['bank_transfer'];
  readonly allowlist: readonly string[];
  readonly #provider: BrowserProvider;
  readonly #affiliate: AffiliateConfig | null;
  readonly #origin: string;
  readonly #host: string;
  readonly #cache: SearchCache;
  readonly #cacheTtl: number;
  readonly #quoteTtl: number;
  readonly #screenshotsDir: string;
  readonly #sessionTtl: number;
  readonly #now: () => number;

  constructor(options: JumiaOptions) {
    this.#provider = options.provider;
    this.#origin = (options.origin ?? DEFAULT_ORIGIN).replace(/\/$/, '');
    this.#host = new URL(this.#origin).hostname;
    this.allowlist = [this.#host];
    this.#cache = options.cache ?? new MemorySearchCache();
    this.#cacheTtl = options.cacheTtlSeconds ?? 900;
    this.#quoteTtl = options.quoteTtlSeconds ?? 90;
    this.#screenshotsDir = options.screenshotsDir ?? '';
    this.#sessionTtl = options.sessionTtlSeconds ?? 1_800;
    this.#affiliate = options.affiliate ?? jforceFromEnv();
    this.#now = options.now ?? (() => Date.now());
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

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const key = `jumia|${input.query.trim().toLowerCase()}|${input.category ?? ''}|${input.limit}|${context.city}`;
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const limit = Math.min(Math.max(input.limit, 1), 20);
    const seen: { page: CatalogInspection | null } = { page: null };
    const found = await this.#provider.run(this.#scope(context), async (run) => {
      const url = `${this.#origin}/catalog/?q=${encodeURIComponent(input.query)}`;
      await run.open(url);
      const raw = await run.page.evaluate(extractCatalog, { limit });
      if (raw.length === 0) {
        seen.page = await run.page.evaluate(inspectCatalog);
        await run.audit('search_empty', { query: input.query, observed: seen.page });
        if (this.#screenshotsDir) {
          const name = `search-empty-${Buffer.from(input.query, 'utf8').toString('base64url').slice(0, 12)}`;
          await run.screenshot(name, this.#screenshotsDir);
        }
      }
      return raw.map((card) => ({
        id: jumiaItemId(card.url),
        merchant: 'jumia',
        title: card.title,
        price: parseMoney(parseNaira(card.price), 'NGN'),
        image: card.image,
        // A card that is not a Jumia product page (a fixture store, a redirect) stays plain.
        url: this.#affiliate && isAffiliableUrl(card.url) ? affiliateLink(card.url, this.#affiliate) : card.url,
      }));
    });
    if (found.length === 0) {
      const inspected = seen.page;
      const servedCards = inspected?.cardCount ?? 0;
      const evidence = {
        query: input.query,
        observed_url: inspected?.url ?? null,
        observed_title: inspected?.title ?? null,
        product_cards: servedCards,
        counts: inspected?.counts ?? null,
        anchors: inspected?.anchors ?? null,
      };
      // A bot challenge is the store refusing us, not an empty shelf. Naming it
      // keeps an egress block from reading as "no matching products".
      if (inspected?.challenge) {
        throw new CommerceError('merchant_blocked', 'the store answered with a bot challenge instead of a catalog', {
          ...evidence,
          challenge: inspected.challenge,
        });
      }
      // Cards on the page but nothing extracted means the markup moved, which is a
      // different failure from a search the store genuinely had no answer for.
      if (servedCards > 0) {
        throw new CommerceError('merchant_unsupported', "the store's catalog markup changed; the page served cards the adapter could not read", evidence);
      }
      throw new CommerceError('not_found', 'the store returned no matching products', evidence);
    }
    const result: SearchResult = { items: found, cached: false };
    this.#cache.set(key, result, this.#cacheTtl);
    return result;
  }

  async item(id: string, context: MerchantContext): Promise<ItemDetail> {
    const url = jumiaUrlFromItemId(id, this.#host);
    return this.#provider.run(this.#scope(context), async (run) => {
      await run.open(url);
      await dismissConsent(run);
      await run.page.waitForLoadState('load').catch(() => undefined);
      await run.page.waitForTimeout(800);
      const page = await run.page.evaluate(extractProduct);
      if (!page.title || !page.price) {
        throw new CommerceError('store_unavailable', 'the product page did not state a title and price');
      }
      return {
        id,
        merchant: 'jumia',
        title: page.title,
        price: parseMoney(parseNaira(page.price), 'NGN'),
        image: page.image,
        url,
        variants: page.variants.map((variant) => ({
          id: variant.id,
          title: variant.title,
          price: parseMoney(parseNaira(variant.price), 'NGN'),
          available: variant.available,
        })),
        addOns: page.addOns.map((addOn) => ({
          id: addOn.id,
          title: addOn.title,
          price: parseMoney(parseNaira(addOn.price), 'NGN'),
        })),
      };
    });
  }

  async quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    if (!Number.isInteger(request.quantity) || request.quantity < 1 || request.quantity > 10) {
      throw new CommerceError('invalid_input', 'quantity must be a whole number from 1 to 10');
    }
    const url = jumiaUrlFromItemId(request.itemId, this.#host);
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

    return this.#provider.run(this.#scope(context, request.mode === 'browser'), async (run) => {
      await run.open(url);
      await dismissConsent(run);
      await run.page.waitForLoadState('load').catch(() => undefined);
      await run.page.waitForTimeout(800);
      const page = await run.page.evaluate(extractProduct);
      if (!page.title || !page.price) {
        throw new CommerceError('store_unavailable', 'the product page did not state a title and price');
      }
      let cart = await run.page.evaluate(extractCart);
      for (let attempt = 1; attempt <= 2 && cart.empty; attempt += 1) {
        if (attempt > 1) {
          await run.open(url);
          await dismissConsent(run);
          await run.page.waitForLoadState('load').catch(() => undefined);
          await run.page.waitForTimeout(800);
        }
        const addToCart = run.page
          .locator('button[data-cy="add-to-cart"], a[data-cy="add-to-cart"], button:has-text("Add to cart"), button:has-text("Buy Now")')
          .first();
        if ((await addToCart.count()) === 0) {
          throw new CommerceError('merchant_unsupported', 'this product has no add-to-cart control');
        }
        await addToCart.click();
        // Jumia adds to the cart over XHR; navigating immediately can beat the write.
        await run.page.waitForTimeout(2_500);
        await run.audit('cart_item_added', { sku: jumiaProductId(url, this.#host), quantity: request.quantity, attempt });
        run.blockHeavyAssets(true);
        await run.open(`${this.#origin}/cart/`);
        await dismissConsent(run);
        await run.page.waitForTimeout(800);
        cart = await run.page.evaluate(extractCart);
      }
      if (cart.empty) throw new CommerceError('store_unavailable', 'the cart is empty after adding the item');

      if (request.quantity > 1) {
        const field = run.page.locator('[data-cy="qty-input"], input[name="quantity"]').first();
        const plus = run.page.locator('[data-cy="qty-plus"], button[aria-label="Increase quantity"]').first();
        if ((await field.count()) > 0) {
          await field.fill(String(request.quantity));
          await field.press('Enter');
          await run.page.waitForLoadState('domcontentloaded');
        } else if ((await plus.count()) > 0) {
          for (let step = 1; step < request.quantity; step += 1) await plus.click();
          await run.page.waitForLoadState('domcontentloaded');
        } else {
          throw new CommerceError('merchant_unsupported', 'the store does not expose a quantity control in the cart');
        }
        cart = await run.page.evaluate(extractCart);
      }
      const row = cart.rows.find((entry) => entry.title.trim() === page.title.trim()) ?? cart.rows[0];
      if (!row) throw new CommerceError('store_unavailable', 'the cart does not list the item that was added');

      const unitPrice = parseMoney(parseNaira(page.price), 'NGN');
      // The line total for this row, read from the page, not the whole cart: another
      // item already in the cart is the person's, not part of this purchase.
      const subtotal = parseMoney(parseNaira(row.price), 'NGN');
      const deliveryLine = cart.delivery ? parseMoney(parseNaira(cart.delivery), 'NGN') : null;
      const soleRow = cart.rows.length === 1;
      const totalLine = soleRow && cart.total ? parseMoney(parseNaira(cart.total), 'NGN') : null;
      const total = totalLine ?? addMoney(subtotal, deliveryLine ?? { currency: 'NGN', units: 0 });
      const quantity = row.quantity;
      const now = this.#now();
      const terms: QuoteTerms = {
        merchant: 'jumia',
        itemId: request.itemId,
        title: page.title,
        quantity,
        unitPrice,
        subtotal,
        fees: { delivery: deliveryLine ?? { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
        total,
        totalIsFinal: Boolean(deliveryLine && totalLine),
        paymentMethod: request.mode === 'handoff' ? 'merchant_checkout' : 'vaulted_card',
        mode: request.mode,
        delivery: target,
        createdAt: now,
        expiresAt: now + this.#quoteTtl * 1000,
      };
      await run.audit('quote_read', { total: total.units, final: terms.totalIsFinal });
      // A browser run's login and cart are worth resuming; the session is
      // encrypted at rest and expires on its own.
      if (request.mode === 'browser') await run.saveSession(this.#sessionTtl);
      return terms;
    });
  }

  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    const url = jumiaUrlFromItemId(request.terms.itemId, this.#host);
    if (request.terms.mode === 'handoff') {
      // The person completes on Jumia's own page: the cart is filled in their
      // own signed-in session and they pay there. A guest cart on the server is
      // not theirs — opening /cart/ on their phone would show an empty cart — so
      // without a linked session this is a login handoff, never a guest cart.
      return this.#provider.run(this.#scope(context, true), async (run) => {
        if (!run.signedIn) {
          throw this.#loginRequired('Jumia keeps a cart only for a signed-in account; the person signs in and links that session');
        }
        await run.open(url);
        await dismissConsent(run);
        await run.page.waitForLoadState('load').catch(() => undefined);
        await run.page.waitForTimeout(800);
        const addToCart = run.page
          .locator('button[data-cy="add-to-cart"], a[data-cy="add-to-cart"], button:has-text("Add to cart"), button:has-text("Buy Now")')
          .first();
        if ((await addToCart.count()) === 0) {
          throw new CommerceError('merchant_unsupported', 'this product has no add-to-cart control');
        }
        await addToCart.click();
        // Jumia adds to the cart over XHR; navigating immediately can beat the write.
        await run.page.waitForTimeout(2_500);
        await run.audit('cart_item_added', { sku: jumiaProductId(url, this.#host), quantity: request.terms.quantity });
        await run.open(`${this.#origin}/cart/`);
        await dismissConsent(run);
        await run.page.waitForTimeout(800);
        const cart = await run.page.evaluate(extractCart);
        if (cart.empty) {
          throw this.#loginRequired('Jumia did not keep the cart for this session; the person signs in and links that session');
        }
        if (!(await this.#signedIn(run))) {
          throw this.#loginRequired('the Jumia session is no longer signed in; the person signs in again and links that session');
        }
        await run.saveSession(this.#sessionTtl);
        return { merchantOrderId: `cart_${hashTerms(request.terms).slice(0, 20)}`, url: `${this.#origin}/cart/` };
      });
    }
    return this.#provider.run(this.#scope(context, true), async (run) => {
      const url = await this.#reachCheckout(run);
      return { merchantOrderId: `browser_${hashTerms(request.terms).slice(0, 20)}`, url };
    });
  }

  /** True when the run's session is signed in on Jumia: the account page opens instead of the login form. */
  async #signedIn(run: Run): Promise<boolean> {
    await run.open(`${this.#origin}/customer/account/`);
    await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await run.page.waitForTimeout(800);
    return !/\/customer\/account\/login|\/login/i.test(new URL(run.page.url()).pathname);
  }

  #loginRequired(detail: string, observedUrl?: string): CommerceError {
    const handoff = this.loginHandoff();
    return new CommerceError('approval_required', detail, {
      login_required: true,
      needs: 'signin',
      ask: 'Jumia will not keep a cart or take payment until they are signed in. Ask which email or phone Jumia should use, and type only that. Send the sign-in link as its own message. They enter the password or code on that link. Never ask for a password, PIN or code in chat, and never invent the email or phone.',
      login_url: handoff.url,
      reconnect_url: handoff.url,
      signin: { tool: 'bailey_browse', open: handoff.url, then: 'signin', finish: 'signin_finish' },
      link_session: { method: 'POST', path: `/v1/sessions/${this.id}`, body: { storage_state: '<Playwright storage state from the signed-in browser>' } },
      ...(observedUrl ? { observed_url: observedUrl } : {}),
    });
  }

  /**
   * Cart to the checkout page, with the person's own session. A login redirect here
   * is the handoff, not a failure: chat never signs anyone in.
   */
  async #reachCheckout(run: Run, item?: { id: string; quantity: number }): Promise<string> {
    await run.open(`${this.#origin}/cart/`);
    let cart = await run.page.evaluate(extractCart);
    if (cart.empty && item) {
      // A guest cart lives in a cookie, so a later run may start without it: put the
      // ordered item back rather than refusing to pay for a cart we can see is empty.
      const url = jumiaUrlFromItemId(item.id, this.#host);
      await run.open(url);
      await dismissConsent(run);
      await run.page.waitForLoadState('load').catch(() => undefined);
      await run.page.waitForTimeout(800);
      const addToCart = run.page
        .locator('button[data-cy="add-to-cart"], a[data-cy="add-to-cart"], button:has-text("Add to cart"), button:has-text("Buy Now")')
        .first();
      if ((await addToCart.count()) === 0) {
        throw new CommerceError('merchant_unsupported', 'this product has no add-to-cart control');
      }
      await addToCart.click();
      await run.page.waitForTimeout(2_500);
      await run.audit('cart_item_readded', { sku: jumiaProductId(url, this.#host), quantity: item.quantity });
      run.blockHeavyAssets(true);
      await run.open(`${this.#origin}/cart/`);
      await dismissConsent(run);
      await run.page.waitForTimeout(800);
      cart = await run.page.evaluate(extractCart);
    }
    if (cart.empty) throw new CommerceError('store_unavailable', 'the saved cart is empty');
    const checkout = run.page
      .locator('button[data-cy="checkout"], a[data-cy="checkout"], button:has-text("Checkout"), a:has-text("Checkout")')
      .first();
    if ((await checkout.count()) === 0) throw new CommerceError('merchant_unsupported', 'the cart has no checkout control');
    await checkout.click();
    await run.page.waitForLoadState('domcontentloaded');
    await run.page.waitForTimeout(2_000);
    const landing = new URL(run.page.url());
    if (/\/customer\/account\/login|\/login/i.test(landing.pathname)) {
      throw this.#loginRequired('the store needs a signed-in session before checkout', run.page.url());
    }
    await run.audit('checkout_reached', { observed_url: run.page.url() });
    return run.page.url();
  }

  /**
   * The card step. Jumia's checkout is reached with the person's own session and
   * then paid by the vaulted card: the card form is the processor's iframe, so the
   * injection searches frames, and only the merchant's own pay control is clicked.
   */
  async payByCard(order: StoredOrder, context: MerchantContext, vault: CardVault,
                  item?: { id: string; quantity: number }, _terms?: QuoteTerms,
                  hooks?: { onTransaction?: (transactionId: string) => Promise<void> | void; cardConsent?: CardConsent; aborted?: () => boolean }): Promise<CardCheckoutResult> {
    return this.#provider.run(this.#scope(context, true), async (run) => {
      const url = order.checkoutUrl ?? (await this.#reachCheckout(run, item));
      if (order.checkoutUrl) await run.open(url);
      const domain = new URL(url).hostname;
      // The payment section may sit behind a "pay with card" control; choosing it is
      // what renders the card form.
      const cardOption = run.page
        .getByRole('button', { name: /pay with card|card payment|debit.{0,3}credit card/i })
        .first();
      if ((await cardOption.count().catch(() => 0)) > 0) {
        await cardOption.click({ timeout: 5_000 }).catch(() => undefined);
        await run.page.waitForTimeout(1_500);
      }
      return payByCard({
        run,
        vault,
        order,
        domain,
        ...(hooks?.onTransaction ? { onTransaction: hooks.onTransaction } : {}),
        ...(hooks?.cardConsent === undefined ? {} : { cardConsent: hooks.cardConsent }),
        ...(hooks?.aborted ? { aborted: hooks.aborted } : {}),
        submit: async () => {
          const pay = run.page
            .getByRole('button', { name: /pay now|place order|complete order|make payment|confirm order/i })
            .first();
          if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 10_000 }).catch(() => undefined);
          await run.page.waitForTimeout(4_000);
        },
      });
    });
  }

  /**
   * The login handoff. Jumia gates checkout behind a session we are not allowed
   * to create for anyone, so the person signs in themselves and we keep only the
   * browser state they produce, encrypted and expiring.
   */
  loginHandoff(): LoginHandoff {
    const returnTo = `${this.#origin}/customer/account/`;
    return {
      url: `${this.#origin}/customer/account/login/?return=${encodeURIComponent(returnTo)}`,
      instructions:
        'Open the link and sign in to Jumia yourself, including any verification step. Then export the browser storage state and POST it to /v1/sessions/jumia. Never send a password, PIN or one-time code.',
    };
  }

  /**
   * Sign the person in to Jumia with the details they typed on our own link.
   * The browser is ours; the password is typed straight into Jumia's form and
   * never stored. A one-time code Jumia asks for is answered on the same link.
   */
  async signIn(
    input: { readonly username: string; readonly password?: string; readonly code?: string; readonly resumeUrl?: string | null },
    context: MerchantContext,
  ): Promise<{ readonly signedIn: boolean; readonly needsCode: boolean; readonly resumeUrl: string | null }> {
    if (!this.#provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to sign in with');
    const resume = input.code !== undefined && input.resumeUrl ? input.resumeUrl : null;
    return this.#provider.run(this.#scope(context, true), async (run) => {
      await run.open(resume ?? `${this.#origin}/customer/account/login/`);
      await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
      await run.page.waitForTimeout(2_000);
      const challenge = /just a moment|performing security verification|verify you are human|checking your browser/i;
      const text = await run.page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      if (challenge.test(text)) {
        throw new CommerceError('store_unavailable', 'Jumia stopped the sign-in at its bot check; nothing was signed in', {
          say_this: 'Jumia stopped the sign-in at its bot check, so nothing was signed in. Try again in a moment or sign in to Jumia yourself.',
        });
      }
      const codeField = run.page.locator('input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[inputmode="numeric"][maxlength]').first();
      if (input.code !== undefined) {
        await codeField.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
        if ((await codeField.count().catch(() => 0)) === 0) {
          throw new CommerceError('invalid_input', 'Jumia is not asking for a code on this page any more; open a fresh sign-in link');
        }
        await codeField.fill(input.code);
        const submit = run.page.getByRole('button', { name: /verify|continue|submit|confirm|login/i }).first();
        if ((await submit.count().catch(() => 0)) > 0) await submit.click({ timeout: 10_000 }).catch(() => undefined);
      } else {
        const username = run.page.locator('#email, input[name="username"], input[type="email"], input[name="email"], input[autocomplete="username"]').first();
        await username.waitFor({ state: 'visible', timeout: 30_000 });
        await username.fill(input.username);
        const password = run.page.locator('#password, input[name="password"], input[type="password"]').first();
        if ((await password.count().catch(() => 0)) === 0) {
          const next = run.page.getByRole('button', { name: /continue|next|log in|login/i }).first();
          if ((await next.count().catch(() => 0)) > 0) await next.click({ timeout: 10_000 }).catch(() => undefined);
          await password.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
        }
        await password.fill(input.password ?? '');
        const login = run.page.getByRole('button', { name: /^(log in|login|sign in)$/i }).first();
        await login.click({ timeout: 10_000 });
      }
      await run.page.waitForTimeout(6_000);
      const stillPassword = await run.page.locator('input[type="password"]').count().catch(() => 0);
      const codeVisible = await codeField.isVisible().catch(() => false);
      const needsCode = stillPassword === 0 && codeVisible;
      const signedIn = stillPassword === 0 && !needsCode && !/\/customer\/account\/login/i.test(run.page.url());
      if (signedIn) await run.saveSession(this.#sessionTtl, { signedIn: true });
      await run.audit('jumia_signin', { signed_in: signedIn, needs_code: needsCode });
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

  /**
   * Read the merchant's own order list with the person's session. Nothing is
   * inferred: an order that is not on the page, or a page that asks us to log in
   * again, yields null rather than a guess.
   */
  async getStatus(_ref: MerchantOrderRef, context: MerchantContext): Promise<MerchantStatus | null> {
    return this.#provider.run(this.#scope(context), async (run) => {
      await run.open(`${this.#origin}/customer/account/orders/`);
      if (/\/customer\/account\/login/i.test(new URL(run.page.url()).pathname)) return null;
      const rows = await run.page.evaluate(extractOrders);
      const row = rows[0];
      if (!row) return null;
      const status = mapMerchantStatus(row.status);
      if (!status) return null;
      const observedTotal = row.total ? parseMoney(parseNaira(row.total), 'NGN') : undefined;
      await run.audit('merchant_status_read', { status, total: observedTotal?.units ?? null });
      return {
        status,
        detail: `${row.status}${row.title ? `: ${row.title}` : ''}`,
        ...(observedTotal ? { observedTotal } : {}),
        ...(row.reference ? { receipt: row.reference } : {}),
      };
    });
  }
}
