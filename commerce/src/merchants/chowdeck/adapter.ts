/**
 * Chowdeck, as a merchant.
 *
 * Everything here runs through the customer's own connection, so a search is their
 * saved address, a cart is their cart, and an order is placed and paid from their
 * wallet — not from us. The adapter never holds a credential and never invents a
 * price: every amount comes back from a tool that says it.
 *
 * Shape notes, from the live server rather than the docs:
 * - a search result is `chowdeck:<vendor_id>:<product_id>`, priced per product;
 * - cart items are `{ item_id, quantity, type: "menu" }`;
 * - `update_cart` replaces the vendor's active cart, and refuses an empty list, so
 *   there is no way to clear a cart through the API — overwriting is the closest.
 *
 * Two ways to buy, and they are not the same list of items:
 * - handoff: the person pays in the Chowdeck app, from their own wallet or their own
 *   saved card. The MCP prices it. Nothing is placed here because the checkout shape
 *   has only ever answered with a refusal.
 * - browser: Bailey fills the store's own cart at chowdeck.com and can pay for it
 *   with the vault card, which is the only surface a card exists on. The store
 *   prices a guest cart, so a quote needs no sign-in; the checkout's phone step does,
 *   which is why an order hands the person a link rather than finishing itself.
 */
import type {
  AddOn,
  ItemDetail,
  LoginHandoff,
  LinkedSession,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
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
import type { BrowserProvider, RunContext } from '../../browser/session.ts';
import { ChowdeckWebApi, type WebPlace, type WebProduct, type WebVendor } from './webapi.ts';
import { CommerceError } from '../../core/errors.ts';
import { addMoney, moneyFromUnits, type Money } from '../../core/money.ts';
import { hashTerms } from '../../core/ids.ts';
import { ChowdeckMcpClient } from './client.ts';
import type { ChowdeckTokens } from './oauth.ts';
import {
  CHOWDECK_STORE_PATH,
  CHOWDECK_WEB_ALLOWLIST,
  CHOWDECK_WEB_ORIGIN,
  addWebItem,
  clearWebCart,
  openWebCheckout,
  readOrderPin,
  readWebCart,
  searchWebVendors,
  setWebAddress,
  type WebCheckout,
} from './web.ts';
import { payByCard, type CardCheckoutResult } from '../../payments/cardcheckout.ts';
import type { CardVault } from '../../payments/vault.ts';
import type { StoredOrder } from '../../core/store.ts';

export const CHOWDECK_MERCHANT = 'chowdeck';
export const CHOWDECK_ITEM_PREFIX = `${CHOWDECK_MERCHANT}:`;

export interface ChowdeckAdapterOptions {
  /** The MCP endpoint this adapter speaks to. */
  readonly endpoint: string;
  /** The customer's tokens, or null when they have not connected. */
  readonly tokens: (userRefHash: string) => Promise<ChowdeckTokens | null>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly quoteTtlSeconds?: number;
  /** The currency to assume when a tool does not state one. */
  readonly currency?: string;
  /** The browser the store's own cart and checkout are driven through. */
  readonly provider?: BrowserProvider;
  /** The store origin a browser run opens. */
  readonly origin?: string;
  /** How long a store sign-in the person linked is kept. */
  readonly sessionTtlSeconds?: number;
  /** How long a browser step may take before it is called unanswered. */
  readonly webTimeoutMs?: number;
  /**
   * Speak to the store's agent surface (MCP) for the catalogue. Off by default:
   * the MCP answers only for a connected account, and the store's own website
   * API answers a guest, which is what a search needs.
   */
  readonly mcp?: boolean;
  /** The store's website API; tests pass one, production builds the default. */
  readonly api?: ChowdeckWebApi;
}

interface VendorRow {
  readonly id: number;
  readonly name?: string;
  readonly slug?: string;
  readonly vendor_type?: string;
  readonly is_open?: boolean;
  readonly minimum_order_amount?: number;
  readonly delivery_price?: number;
  readonly currency?: string;
  readonly logo_url?: string;
  readonly products?: readonly ProductRow[];
}

interface ProductRow {
  readonly id: number;
  readonly vendor_id?: number;
  readonly name?: string;
  readonly price?: number;
  readonly currency?: string;
  readonly in_stock?: boolean;
  readonly images?: ReadonlyArray<{ path?: string }>;
  readonly description?: string;
}

interface AddressRow {
  readonly id: number;
  readonly pretty_name?: string;
  readonly city?: string;
  readonly state?: string;
  readonly street?: string;
}

interface CartRow {
  readonly id: number;
  readonly vendor_id?: number;
  readonly address_id?: number;
  readonly total_price?: number;
  readonly currency?: string;
  readonly cart_items?: ReadonlyArray<{ item_id?: number; name?: string; quantity?: number; price_per_quantity?: number }>;
}

export function chowdeckItemId(vendorId: number, productId: number): string {
  return `${CHOWDECK_ITEM_PREFIX}${vendorId}:${productId}`;
}

export function parseChowdeckItemId(itemId: string): { vendorId: number; productId: number } {
  if (!itemId.startsWith(CHOWDECK_ITEM_PREFIX)) {
    throw new CommerceError('invalid_input', 'a Chowdeck item id starts with chowdeck:');
  }
  const [vendor, product] = itemId.slice(CHOWDECK_ITEM_PREFIX.length).split(':');
  const vendorId = Number(vendor);
  const productId = Number(product);
  if (!Number.isSafeInteger(vendorId) || vendorId <= 0 || !Number.isSafeInteger(productId) || productId <= 0) {
    throw new CommerceError('invalid_input', 'a Chowdeck item id carries a vendor and a product, as chowdeck:<vendor>:<product>');
  }
  return { vendorId, productId };
}

/** The `data` a tool returned, or a refusal carrying what the store said. */
function toolData<T>(result: { structured?: unknown; content: readonly { text?: string }[] }, tool: string): T {
  const structured = result.structured as { data?: T; message?: string; status?: string } | undefined;
  if (structured && structured.data !== undefined) return structured.data;
  const said = result.content.map((entry) => entry.text ?? '').join(' ').trim();
  throw new CommerceError('store_unavailable', `Chowdeck's ${tool} answered without data`, { said: said.slice(0, 300) });
}

function priceOf(units: number | undefined, currency: string): Money | null {
  if (units === undefined || !Number.isSafeInteger(units) || units <= 0) return null;
  try {
    return moneyFromUnits(units, currency as Money['currency']);
  } catch {
    return null;
  }
}

/**
 * What the store sends where it has no number for us: the largest int32, in kobo.
 *
 * A shop row carries this instead of a price, so it is not a cheap thing and not
 * an expensive one — it is an absence, and a person must never be shown it as a
 * shelf price (it reads as ₦21,474,836.47).
 */
const UNPRICED_UNITS = 2_147_483_647;

/** Words a shelf can be matched on: a request word like "for" matches nothing. */
const SEARCH_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'some', 'any', 'that', 'this', 'want', 'need', 'please']);

function searchWords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !SEARCH_STOP_WORDS.has(word));
  return words;
}

/** How many of the words a name carries; a category word carries none, by design. */
function matchScore(words: readonly string[], name: string): number {
  const haystack = name.toLowerCase();
  return words.reduce((score, word) => (haystack.includes(word) ? score + 1 : score), 0);
}

/**
 * What the store calls a whole aisle.
 *
 * The store searches what a shop sells, so "groceries" matches nothing — no shop
 * sells a thing by that name. The word a person uses for an aisle is turned into
 * the word the store uses for the kind of shop that stocks it.
 */
const AISLE_TERMS: ReadonlyArray<{ readonly ask: RegExp; readonly term: string }> = [
  { ask: /grocer|supermarket|provision|shopping|staple|basket|foodstuff/i, term: 'supermarket' },
  { ask: /pharmac|medicine|drug|chemist|tablet/i, term: 'pharmacy' },
  { ask: /restaurant|takeaway|takeout|jollof|fast food/i, term: 'restaurant' },
];

/** What a grocery run is actually made of, so an aisle does not answer with the bar. */
const STAPLES = [
  'rice', 'beans', 'oil', 'milk', 'bread', 'egg', 'tomato', 'pepper', 'onion', 'garri',
  'flour', 'sugar', 'salt', 'water', 'soap', 'detergent', 'noodle', 'pasta', 'spaghetti',
  'cereal', 'butter', 'margarine', 'yam', 'plantain', 'chicken', 'fish', 'meat', 'tin',
  'biscuit', 'juice', 'tea', 'coffee', 'seasoning', 'maggi', 'crayfish', 'vegetable',
];

function stapleScore(name: string): number {
  const haystack = name.toLowerCase();
  return STAPLES.reduce((score, word) => (haystack.includes(word) ? score + 1 : score), 0);
}

function aisleTerm(query: string): string | null {
  for (const entry of AISLE_TERMS) if (entry.ask.test(query)) return entry.term;
  return null;
}

/**
 * The kinds of shop an aisle is stocked by.
 *
 * The store knows the kinds it sells from, so an aisle is asked for as the kinds
 * of shop that hold it: groceries are a supermarket first, then the local market
 * and the store's own warehouse, in the order a person would look.
 */
const AISLE_KINDS: Readonly<Record<string, readonly string[]>> = {
  supermarket: ['supermarket', 'local-market', 'chowstore'],
  pharmacy: ['pharmacy'],
  restaurant: ['restaurant'],
};

function aisleKinds(query: string): readonly string[] {
  const term = aisleTerm(query);
  return term === null ? [] : (AISLE_KINDS[term] ?? []);
}

/** Whether a saved address is in the city or state asked for. */
function matchesPlace(row: AddressRow, wanted: string): boolean {
  return (row.city ?? '').toLowerCase().includes(wanted) || (row.state ?? '').toLowerCase().includes(wanted);
}

/** Whether a saved address is the street the person named, by its own words. */
function matchesStreet(row: AddressRow, street: string): boolean {
  const words = searchWords(street);
  if (words.length === 0) return false;
  return matchScore(words, `${row.street ?? ''} ${row.pretty_name ?? ''}`) >= Math.min(2, words.length);
}

function webSlug(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The segment the store's own vendor URLs use for a kind of shop. */
function vendorTypePath(type: string): string {
  const clean = webSlug(type);
  if (clean === 'supermarket' || clean === 'supermarkets') return 'supermarkets';
  if (clean === 'restaurant' || clean === 'restaurants') return 'restaurants';
  if (clean === 'pharmacy' || clean === 'pharmacies') return 'pharmacies';
  if (clean === 'local-market' || clean === 'local-markets') return 'local-market';
  return clean;
}

/** The shop's own page, built the way the store builds it. */
function vendorUrl(vendor: WebVendor): string {
  const city = webSlug(vendor.location);
  const type = vendorTypePath(vendor.type);
  return city !== '' && type !== '' && vendor.slug !== ''
    ? `https://chowdeck.com/store/${city}/${type}/${vendor.slug}`
    : 'https://chowdeck.com/store';
}

export class ChowdeckAdapter implements MerchantAdapter {
  readonly id = CHOWDECK_MERCHANT;
  /**
   * Handoff pays in the Chowdeck app from the customer's own wallet or saved card,
   * and needs the store's agent connection. Browser pays on the store's own
   * checkout, which is where a card exists at all and where a guest can shop.
   */
  get modes(): readonly OrderMode[] {
    return this.#options.mcp === true ? ['handoff', 'browser'] : ['browser'];
  }
  /** The vault card, for a cart paid on chowdeck.com's own checkout. */
  readonly rails: readonly MerchantRailId[] = ['card_vault'];
  /** The store's cart is one shop's cart, and it holds as many lines as it is given. */
  readonly baskets = true;
  readonly allowlist: readonly string[] = [...CHOWDECK_WEB_ALLOWLIST];
  readonly #options: ChowdeckAdapterOptions;
  readonly #origin: string;
  readonly #sessionTtl: number;
  readonly #webTimeout: number;
  #web: ChowdeckWebApi | undefined;

  constructor(options: ChowdeckAdapterOptions) {
    this.#options = options;
    this.#origin = (options.origin ?? CHOWDECK_WEB_ORIGIN).replace(/\/$/, '');
    this.#sessionTtl = options.sessionTtlSeconds ?? 43_200;
    this.#webTimeout = options.webTimeoutMs ?? 20_000;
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

  #provider(): BrowserProvider {
    const provider = this.#options.provider;
    if (!provider) {
      throw new CommerceError('merchant_unsupported', 'this deployment has no browser, so Chowdeck cannot be paid on its website');
    }
    return provider;
  }

  get #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  get #currency(): string {
    return this.#options.currency ?? 'NGN';
  }

  #api(): ChowdeckWebApi {
    this.#web ??= this.#options.api ?? new ChowdeckWebApi();
    return this.#web;
  }

  async #client(context: MerchantContext): Promise<ChowdeckMcpClient> {
    const tokens = await this.#options.tokens(context.userId);
    if (!tokens) {
      // A connection is filed under one reference, so a refusal names the lookup it
      // made: the person's own text when there was one, and the leading part of the
      // hash either way. Without this, "connected" and "not connected" are two
      // answers nobody can reconcile.
      const key = context.userId.slice(0, 8);
      const named = (context.userRef ?? '').trim();
      throw new CommerceError(
        'approval_required',
        named === ''
          ? `this call named no person, so it looked for a Chowdeck connection under the caller's own key (${key}) and found none; pass user_ref — the same one the connection was made with — and try again`
          : `this person has not connected their Chowdeck account yet: no connection is filed under "${named}" (${key})`,
        {
          connect: { provider: CHOWDECK_MERCHANT, path: '/v1/connections/chowdeck/start' },
          connection: {
            provider: CHOWDECK_MERCHANT,
            user_ref: named === '' ? null : named,
            connection_key: key,
            next_step: named === ''
              ? 'Pass the same user_ref this person connected with, or reconnect with store_connect start and that ref.'
              : 'Reconnect with store_connect start and this exact user_ref. If a stale connection is under another reference, call store_connect disconnect there first.',
          },
        },
      );
    }
    return new ChowdeckMcpClient({
      endpoint: this.#options.endpoint,
      accessToken: tokens.accessToken,
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    });
  }

  /**
   * The address a search or cart runs against.
   *
   * The place decides the shops that deliver, so a search in Enugu runs against
   * an Enugu address. The store prices against one saved to the customer's own
   * account, and a city the account has no address in is not a dead end: a street
   * the person names is resolved and saved, which is what naming it asks for.
   */
  async #address(client: ChowdeckMcpClient, city: string, address?: string): Promise<AddressRow> {
    const saved = toolData<AddressRow[]>(await client.callTool('get_saved_addresses', {}), 'get_saved_addresses');
    const wanted = city.trim().toLowerCase();
    const street = (address ?? '').trim();
    const inCity = wanted === '' ? saved : saved.filter((row) => matchesPlace(row, wanted));
    if (street !== '') {
      const named = inCity.find((row) => matchesStreet(row, street));
      if (named !== undefined) return named;
    }
    if (inCity.length > 0) return inCity[0] as AddressRow;
    if (street !== '') return this.#saveAddress(client, city, street);
    const cities = [...new Set(saved.map((row) => (row.city ?? '').trim()).filter((value) => value !== ''))];
    throw new CommerceError(
      'merchant_unsupported',
      cities.length === 0
        ? 'this Chowdeck account has no saved delivery address; name the street to deliver to and it is saved to the account, or add one in the Chowdeck app'
        : `this Chowdeck account has no saved address in ${city}: it has ${cities.join(', ')}. Name a street in ${city} and it is saved to the account, or add one in the Chowdeck app`,
      { city, saved_cities: cities },
    );
  }

  /**
   * A street the person named, resolved and saved to their own account.
   *
   * Chowdeck asks a save to be confirmed, and naming the street in the order is
   * that confirmation: the person chose where it goes. Nothing is invented — the
   * store's own resolver states the city, state and coordinates that are saved.
   */
  async #saveAddress(client: ChowdeckMcpClient, city: string, street: string): Promise<AddressRow> {
    const query = street.toLowerCase().includes(city.trim().toLowerCase()) ? street : `${street}, ${city}`;
    const places = toolData<Array<{ place_id?: string; description?: string }>>(
      await client.callTool('search_addresses', { query }),
      'search_addresses',
    );
    const place = places.find((entry) => typeof entry.place_id === 'string' && entry.place_id !== '');
    if (place?.place_id === undefined) {
      throw new CommerceError('not_found', `Chowdeck has no address matching "${query}": name the street and area the way the store has them`, { query });
    }
    const resolved = toolData<Record<string, unknown>>(
      await client.callTool('resolve_address', { place_id: place.place_id }),
      'resolve_address',
    );
    const latitude = Number(resolved.latitude);
    const longitude = Number(resolved.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new CommerceError('store_unavailable', 'Chowdeck resolved the address without coordinates', { query });
    }
    const savedCity = String(resolved.city ?? city).trim() || city;
    const savedState = String(resolved.state ?? '').trim() || savedCity;
    return toolData<AddressRow>(await client.callTool('save_address', {
      street: String(resolved.street ?? street).trim() || street,
      pretty_name: String(resolved.pretty_name ?? place.description ?? street).trim() || street,
      city: savedCity,
      state: savedState,
      country: String(resolved.country ?? 'Nigeria').trim() || 'Nigeria',
      latitude,
      longitude,
      confirmed: true,
    }), 'save_address');
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    if (this.#options.mcp !== true) return this.#searchOnWeb(input, context);
    const client = await this.#client(context);
    try {
      const address = await this.#address(client, context.city, input.address);
      const limit = Math.min(Math.max(input.limit, 1), 20);
      const ask = async (vendorType?: string): Promise<VendorRow[]> => toolData<VendorRow[]>(
        await client.callTool('search_products', {
          query: input.query,
          address_id: address.id,
          per_page: limit,
          ...(vendorType === undefined ? {} : { vendor_type: vendorType }),
        }),
        'search_products',
      );
      // An aisle word is a kind of shop, not a product: the store is asked for the
      // kinds that stock it, in the order a person would look, until one answers.
      const kinds = aisleKinds(input.query);
      let vendors = kinds.length === 0 ? await ask() : [];
      for (const kind of kinds) {
        const found = await ask(kind);
        vendors = vendors.concat(found);
        if (found.some((vendor) => (vendor.products?.length ?? 0) > 0)) break;
      }
      if (kinds.length > 0 && vendors.length === 0) vendors = await ask();
      // A shop can answer for more than one kind of shop; it is still one shop.
      vendors = [...new Map(vendors.map((vendor) => [vendor.id, vendor])).values()];
      const items = vendors.flatMap((vendor) => (vendor.products ?? []).flatMap((product) => {
        const item = this.#itemOf(vendor, product);
        return item === null ? [] : [item];
      }));
      // The store matched shops rather than products: a category word like
      // "groceries" names no product, so the shelf it returns is empty while the
      // shops are not. Ask those shops what they sell instead of reporting a
      // bare nothing, and for an aisle take its staples rather than the bar.
      if (items.length === 0 && vendors.length > 0) {
        const aisle = aisleTerm(input.query) !== null;
        for (const vendor of vendors.slice(0, 3)) {
          const catalogue = toolData<ProductRow[]>(
            await client.callTool('get_vendor_catalog', { vendor_id: vendor.id }),
            'get_vendor_catalog',
          );
          const shelf = aisle
            ? catalogue
                .map((product) => ({ product, score: stapleScore(product.name ?? '') }))
                .sort((left, right) => right.score - left.score)
                .map((entry) => entry.product)
            : catalogue;
          for (const product of shelf) {
            const item = this.#itemOf(vendor, product);
            if (item !== null) items.push(item);
            if (items.length >= limit) break;
          }
          if (items.length >= limit) break;
        }
      }
      if (items.length === 0) {
        // Shops came back but nothing in them could be priced: the store matched
        // shops, not products, and its catalogue stated no buyable line either.
        if (vendors.length > 0) {
          const names = vendors.slice(0, 3).map((vendor) => vendor.name ?? `#${vendor.id}`).join(', ');
          throw new CommerceError(
            'not_found',
            `Chowdeck answered "${input.query}" with shops (${names}) but no priced products under them, so there is nothing to buy: name what you want from one of them, such as "rice" or "milk"`,
            { merchant: this.id, query: input.query.slice(0, 80), shops: vendors.slice(0, 3).map((vendor) => vendor.id) },
          );
        }
        throw new CommerceError(
          'not_found',
          `Chowdeck found nothing for "${input.query}": its search matches product names, so search a product word (rice, milk, tomatoes, bread) or name the shop you want`,
          { merchant: this.id, query: input.query.slice(0, 80) },
        );
      }
      return { items: items.slice(0, limit), cached: false };
    } finally {
      await client.close();
    }
  }

  /**
   * One product as a result, or null when the row is not a product at all.
   *
   * The store answers an aisle word with shop rows as well as product rows, and a
   * shop row has no price of its own: it carries the int32 sentinel, and its id is
   * the shop's. Both are refused here rather than priced, because a placeholder
   * that reaches a person is indistinguishable from a real number.
   */
  #itemOf(vendor: VendorRow, product: ProductRow): SearchItem | null {
    if (!Number.isSafeInteger(product.id) || product.id <= 0) return null;
    // A row about the shop itself, not about something on its shelf.
    if (product.id === vendor.id && product.vendor_id === undefined) return null;
    if (product.price !== undefined && (!Number.isSafeInteger(product.price) || product.price >= UNPRICED_UNITS)) return null;
    const price = priceOf(product.price, product.currency ?? vendor.currency ?? this.#currency);
    if (price === null || product.name === undefined) return null;
    return {
      id: chowdeckItemId(vendor.id, product.id),
      merchant: this.id,
      title: product.name,
      price,
      image: product.images?.[0]?.path ?? vendor.logo_url ?? '',
      url: vendor.slug ? `https://chowdeck.com/${vendor.slug}` : 'https://chowdeck.com',
    };
  }

  /**
   * The store's own catalogue, read the way its website reads it.
   *
   * The place decides the answer: the store lists the shops that deliver there, so
   * a search for Enugu answers with Enugu shops instead of whatever the default
   * city happens to be. A query that names a shop rather than a product still
   * answers with that shop's shelf, which is what "groceries" means.
   */
  async #searchOnWeb(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const limit = Math.min(Math.max(input.limit, 1), 20);
    const api = this.#api();
    const places = await api.places(input.address ?? context.city);
    // The city on its own geocodes to the city's outline, which the store prices
    // nothing against; the street does. Ask each place in turn which has shops.
    const ask = async (query: string): Promise<{ vendors: WebVendor[]; place: WebPlace }> => {
      for (const candidate of places.slice(0, 3)) {
        const found = await api.vendors(candidate.id, query);
        if (found.length > 0) return { vendors: found, place: candidate };
      }
      return { vendors: [], place: places[0] as WebPlace };
    };
    let { vendors, place } = await ask(input.query);
    if (vendors.length === 0) {
      // An aisle word matches no shop, so the shop that stocks the aisle answers.
      const term = aisleTerm(input.query);
      if (term !== null) ({ vendors, place } = await ask(term));
    }
    if (vendors.length === 0) {
      throw new CommerceError(
        'not_found',
        `Chowdeck has no shop for "${input.query}" delivering to "${input.address ?? context.city}": it prices against a street and area, so ask the person where exactly they are`,
        { query: input.query.slice(0, 80), place: input.address ?? context.city },
      );
    }
    // A closed shop cannot be bought from, but it is still what the person asked
    // for, so it only answers when nothing open does.
    const open = vendors.filter((vendor) => vendor.isOpen);
    const shops = (open.length > 0 ? open : vendors).slice(0, 3);
    const words = searchWords(input.query);
    const found: Array<{ item: SearchItem; score: number }> = [];
    const aisle = aisleTerm(input.query) !== null;
    for (const vendor of shops) {
      // The search states what it matched, so a menu is only needed when it did not.
      const stated = vendor.products.filter((product) => product.inStock);
      const products = stated.length > 0 ? stated : (await api.menu(vendor.id)).filter((product) => product.inStock);
      const scored = products.map((product) => ({
        product,
        score: matchScore(words, product.name),
        staple: aisle ? stapleScore(product.name) : 0,
      }));
      const matched = scored.filter((entry) => entry.score > 0);
      // An aisle asks for a shop's staples, not for whatever it lists first.
      const shelf = (matched.length > 0
        ? matched
        : scored.slice().sort((left, right) => right.staple - left.staple).slice(0, limit)
      ).slice(0, limit);
      for (const entry of shelf) {
        const item = this.#webItem(vendor, entry.product);
        if (item !== null) found.push({ item, score: entry.score + entry.staple });
      }
      if (found.length >= limit) break;
    }
    if (found.length === 0) {
      throw new CommerceError(
        'not_found',
        `Chowdeck found nothing for "${input.query}" near ${place.pretty}: the shops it matched list no items right now`,
        { query: input.query.slice(0, 80), place: place.pretty },
      );
    }
    found.sort((left, right) => right.score - left.score);
    return { items: found.slice(0, limit).map((entry) => entry.item), cached: false };
  }

  #webItem(vendor: WebVendor, product: WebProduct): SearchItem | null {
    const price = priceOf(product.units, product.currency || this.#currency);
    if (price === null) return null;
    return {
      id: chowdeckItemId(vendor.id, product.id),
      merchant: this.id,
      title: product.name,
      price,
      image: product.image || vendor.logo,
      url: vendorUrl(vendor),
    };
  }

  async item(id: string, context: MerchantContext): Promise<ItemDetail> {
    const { vendorId, productId } = parseChowdeckItemId(id);
    if (this.#options.mcp !== true) {
      const product = (await this.#api().menu(vendorId)).find((entry) => entry.id === productId);
      if (!product) throw new CommerceError('not_found', 'this shop no longer lists that item');
      const price = priceOf(product.units, product.currency);
      if (price === null) throw new CommerceError('store_unavailable', 'this item stated no price');
      const variants: readonly Variant[] = [];
      const addOns: readonly AddOn[] = [];
      return {
        id,
        merchant: this.id,
        title: product.name,
        price,
        image: product.image,
        url: 'https://chowdeck.com/store',
        variants,
        addOns,
      };
    }
    const client = await this.#client(context);
    try {
      // The catalogue is paged, and a supermarket's runs to thousands of lines: one
      // page would report a real item as missing.
      let product: ProductRow | undefined;
      for (let page = 1; page <= 20 && product === undefined; page += 1) {
        const products = toolData<ProductRow[]>(
          await client.callTool('get_vendor_catalog', { vendor_id: vendorId, page, per_page: 50 }),
          'get_vendor_catalog',
        );
        product = products.find((entry) => entry.id === productId);
        if (products.length < 50) break;
      }
      if (!product) throw new CommerceError('not_found', 'this vendor no longer lists that item');
      const price = priceOf(product.price, product.currency ?? this.#currency);
      if (price === null) throw new CommerceError('store_unavailable', 'this item stated no price');
      const variants: readonly Variant[] = [];
      const addOns: readonly AddOn[] = [];
      return {
        id,
        merchant: this.id,
        title: product.name ?? 'Chowdeck item',
        price,
        image: product.images?.[0]?.path ?? '',
        url: `https://chowdeck.com`,
        variants,
        addOns,
      };
    } finally {
      await client.close();
    }
  }

  async quote(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    if (!Number.isInteger(request.quantity) || request.quantity < 1 || request.quantity > 20) {
      throw new CommerceError('invalid_input', 'quantity must be a whole number from 1 to 20');
    }
    if (request.mode === 'browser') return this.#quoteOnWeb(request, context);
    if (this.#options.mcp !== true) {
      throw new CommerceError(
        'merchant_unsupported',
        'Chowdeck is bought on its own website while its agent connection is off: quote with mode "browser", which prices the store’s own cart',
        { modes: ['browser'] },
      );
    }
    const { vendorId, productId } = parseChowdeckItemId(request.itemId);
    const client = await this.#client(context);
    try {
      const named = request.delivery.type === 'address' ? request.delivery.address : null;
      const address = await this.#address(client, named?.city ?? context.city, named?.street);
      // The person asked for a card and this account keeps none at the store, so the
      // card that pays is the vault's, on the store's own checkout. Pricing through
      // the wallet would refuse for funds the person never meant to spend — the one
      // case where a card matters most.
      // Only an address can be driven on the website; coordinates keep the store's
      // own answer, which names the instruments it does offer.
      if (request.delivery.type === 'address' && await this.#cardOnlyThroughVault(client, request.paymentMethod)) {
        await client.close();
        return this.#quoteOnWeb({ ...request, mode: 'browser', paymentMethod: 'card' }, context);
      }
      // Overwrite the vendor's cart rather than adding: a cart cannot be cleared
      // through the API, so one cart per vendor is what keeps leftovers bounded.
      // Every line already in it is set to zero first, because an update that adds
      // instead of replacing would price the person's last basket twice.
      const existing = await client.callTool('get_cart', { vendor_id: vendorId }).catch(() => null);
      const leftovers = existing === null
        ? []
        : toolData<CartRow>(existing, 'get_cart').cart_items ?? [];
      const cleared = leftovers.flatMap((line) => (typeof line.item_id === 'number'
        ? [{ item_id: line.item_id, quantity: 0, type: 'menu' }]
        : []));
      await client.callTool('update_cart', {
        vendor_id: vendorId,
        address_id: address.id,
        items: [...cleared, { item_id: productId, quantity: request.quantity, type: 'menu' }],
      }).catch(async (error: unknown) => {
        // No active cart yet is the one case that needs create.
        const message = error instanceof Error ? error.message : '';
        if (!/cart/i.test(message)) throw error;
        await client.callTool('create_cart', {
          vendor_id: vendorId,
          address_id: address.id,
          items: [{ item_id: productId, quantity: request.quantity, type: 'menu' }],
        });
      });

      const cart = toolData<CartRow>(await client.callTool('get_cart', { vendor_id: vendorId }), 'get_cart');
      const currency = cart.currency ?? this.#currency;
      const subtotal = priceOf(cart.total_price, currency);
      if (subtotal === null) throw new CommerceError('store_unavailable', 'the cart stated no total');

      // The store's own checkout is where delivery and any fee are stated. It refuses
      // before answering when the wallet cannot cover it, which is information the
      // person needs, not a failure to hide.
      let total = subtotal;
      let delivery: Money | null = null;
      let totalIsFinal = false;
      const option = await this.#paymentOption(client, subtotal.units, currency, request.paymentMethod);
      const prepared = await client.callTool('prepare_checkout', {
        cart_id: cart.id,
        address_id: address.id,
        payment_method: option.method,
        ...(option.id !== undefined ? { payment_method_id: option.id } : {}),
      }).catch((error: unknown) => {
        const said = error instanceof Error ? error.message : 'the store could not price this checkout';
        throw new CommerceError('payment_failed', `Chowdeck could not price this checkout: ${said}`, { vendor_id: vendorId });
      });
      const quoteData = toolData<Record<string, unknown>>(prepared, 'prepare_checkout');
      const statedTotal = Number(quoteData.total ?? quoteData.total_price ?? quoteData.amount ?? NaN);
      const statedDelivery = Number(quoteData.delivery_fee ?? quoteData.delivery_price ?? NaN);
      if (Number.isSafeInteger(statedTotal) && statedTotal > 0) {
        total = priceOf(statedTotal, currency) ?? total;
        delivery = Number.isSafeInteger(statedDelivery) && statedDelivery >= 0
          ? (statedDelivery === 0 ? { currency: currency as Money['currency'], units: 0 } : priceOf(statedDelivery, currency))
          : null;
        // Final only when the store stated both what it charges and what it delivers for.
        totalIsFinal = delivery !== null;
      }
      const zero: Money = { currency: currency as Money['currency'], units: 0 };
      const now = this.#now;
      const target = request.delivery.type === 'address'
        ? {
            summary: `${request.delivery.address.city}, ${request.delivery.address.state}`,
            targetHash: hashTerms(request.delivery.address),
          }
        : {
            summary: `${request.delivery.coordinates.latitude.toFixed(4)}, ${request.delivery.coordinates.longitude.toFixed(4)}`,
            targetHash: hashTerms(request.delivery.coordinates),
          };
      return {
        merchant: this.id,
        itemId: request.itemId,
        title: this.#titleFromCart(cart) ?? 'Chowdeck order',
        quantity: request.quantity,
        unitPrice: priceOf(Math.round(subtotal.units / request.quantity), currency) ?? subtotal,
        subtotal,
        fees: { delivery: delivery ?? zero, service: zero, other: [] },
        total: totalIsFinal ? total : addMoney(subtotal, delivery ?? zero),
        totalIsFinal,
        // The instrument that will actually pay, as the store named it.
        paymentMethod: `${CHOWDECK_MERCHANT}:${option.method}`,
        mode: 'handoff',
        delivery: target,
        createdAt: now,
        expiresAt: now + (this.#options.quoteTtlSeconds ?? 90) * 1000,
      };
    } finally {
      await client.close();
    }
  }

  /**
   * Whether a card the person asked for can only be the vault's.
   *
   * The store pays from its own wallet or a card it already keeps; when the account
   * keeps no card there, "pay by card" means the vault card at the store's own
   * checkout. Asking the store for a card it does not have would refuse for wallet
   * funds the person never meant to spend.
   */
  async #cardOnlyThroughVault(client: ChowdeckMcpClient, wanted?: string): Promise<boolean> {
    if (wanted === undefined) return false;
    const asked = wanted.trim().toLowerCase();
    if (asked !== 'card' && asked !== 'vaulted_card') return false;
    const options = await client.callTool('get_payment_options', { currency: this.#currency, amount: 1 })
      .then((result) => toolData<Array<{ type?: string; id?: number }>>(result, 'get_payment_options'))
      .catch(() => []);
    return !options.some((option) => /card/i.test(String(option.type ?? '')) && Number.isSafeInteger(option.id));
  }

  /**
   * How this customer can pay at Chowdeck.
   *
   * The store decides: a saved card if they have one, otherwise the wallet. We
   * never enter a payment method here — adding a card is done in the Chowdeck app —
   * so this only chooses among what the store already offers.
   */
  async #paymentOption(
    client: ChowdeckMcpClient,
    amount: number,
    currency: string,
    wanted?: string,
  ): Promise<{ method: string; id?: number; label: string }> {
    const options = toolData<Array<{ type?: string; pretty_name?: string; id?: number }>>(
      await client.callTool('get_payment_options', { currency, amount }),
      'get_payment_options',
    );
    const card = options.find((option) => /card/i.test(String(option.type ?? '')) && Number.isSafeInteger(option.id));
    const wallet = options.find((option) => /wallet/i.test(String(option.type ?? '')));
    if (wanted !== undefined) {
      // The person said which one. Honour it, or say plainly what the store offers —
      // never quietly pay with something else.
      const ask = wanted.trim().toLowerCase();
      const chosen = ask === 'card'
        ? card
        : ask === 'wallet'
          ? wallet
          : options.find((option) => String(option.type ?? '').toLowerCase() === ask);
      if (!chosen) {
        const offered = options.map((option) => String(option.type ?? 'unknown'));
        throw new CommerceError(
          'merchant_unsupported',
          `Chowdeck does not offer ${wanted} for this order. It offers: ${offered.join(', ')}.`,
          { offered, asked: wanted },
        );
      }
      return {
        method: String(chosen.type),
        ...(Number.isSafeInteger(chosen.id) ? { id: chosen.id as number } : {}),
        label: chosen.pretty_name ?? String(chosen.type),
      };
    }
    if (card) return { method: String(card.type), id: card.id as number, label: card.pretty_name ?? 'card' };
    if (wallet) return { method: String(wallet.type), label: wallet.pretty_name ?? 'wallet' };
    const first = options[0];
    if (first?.type) return { method: String(first.type), label: first.pretty_name ?? String(first.type) };
    throw new CommerceError('payment_failed', 'Chowdeck offers no way to pay this order; add a card or top up the wallet in the app');
  }

  /**
   * What the store calls this item and what it charges.
   *
   * The site finds an item by its name, so the name is what a browser quote needs;
   * the website API states it with nobody connected, which is what lets the browser
   * path run while the agent connection is off.
   */
  async #advertised(
    vendorId: number,
    productId: number,
    context: MerchantContext,
    source: 'mcp' | 'web' = this.#options.mcp === true ? 'mcp' : 'web',
  ): Promise<{ name: string; price: Money | null; currency: string; category: string; inStock: boolean }> {
    // A browser quote is priced by the store's own website, so its catalogue answers
    // first there; an id a search returned through the agent connection still has to
    // resolve when the website's own menu does not list it, so the agent catalogue
    // answers second rather than the item being called missing.
    if (source === 'web' || this.#options.mcp !== true) {
      const onWeb = (await this.#api().menu(vendorId)).find((entry) => entry.id === productId);
      if (onWeb) {
        // The shelf says whether it is there; a cart cannot be filled with something
        // the shop has marked out of stock, so the quote says so rather than trying.
        if (!onWeb.inStock) {
          throw new CommerceError('not_found', `${onWeb.name} is out of stock at this shop right now`, {
            item: onWeb.name.slice(0, 80),
          });
        }
        return {
          name: onWeb.name,
          price: priceOf(onWeb.units, onWeb.currency),
          currency: onWeb.currency,
          category: onWeb.category,
          inStock: onWeb.inStock,
        };
      }
      if (this.#options.mcp !== true) throw new CommerceError('not_found', 'this shop no longer lists that item');
    }
    const client = await this.#client(context);
    try {
      // The catalogue is paged, and a supermarket's runs to thousands of lines: one
      // page would report a real item as missing.
      let product: ProductRow | undefined;
      for (let page = 1; page <= 20 && product === undefined; page += 1) {
        const products = toolData<ProductRow[]>(
          await client.callTool('get_vendor_catalog', { vendor_id: vendorId, page, per_page: 50 }),
          'get_vendor_catalog',
        );
        product = products.find((entry) => entry.id === productId);
        if (products.length < 50) break;
      }
      if (!product) throw new CommerceError('not_found', 'this vendor no longer lists that item');
      return {
        name: product.name ?? '',
        price: priceOf(product.price, product.currency ?? this.#currency),
        currency: product.currency ?? this.#currency,
        category: '',
        inStock: product.in_stock !== false,
      };
    } finally {
      await client.close();
    }
  }

  #titleFromCart(cart: CartRow): string | null {
    const first = cart.cart_items?.[0];
    return first?.name ?? null;
  }

  /**
   * The same item, priced by the store's own checkout.
   *
   * The store finds a vendor by what it sells, so the item's own name is what opens
   * its page; the cart is then filled the way a person fills it and left for the
   * checkout to price. Nothing here signs in — a guest cart is the store's default —
   * which is what lets a card quote work before anyone has linked a session.
   */
  /**
   * The basket priced by the store's own cart.
   *
   * A guest's cart lives on the store's server: writing it states the total and
   * anything wrong with it, and the shop states its delivery fee for the address
   * the cart was written for. That is the whole quote, in seconds, and it is the
   * same cart the checkout reads.
   */
  async #quoteOnApi(
    request: QuoteRequest,
    lines: ReadonlyArray<{ vendorId: number; productId: number; quantity: number }>,
    advertised: ReadonlyArray<{ itemId: string; title: string; quantity: number; unitPrice: Money | null; currency: string; category: string }>,
    context: MerchantContext,
  ): Promise<QuoteTerms> {
    if (request.delivery.type !== 'address') {
      throw new CommerceError('invalid_input', 'this path needs a delivery address, not coordinates');
    }
    const address = request.delivery.address;
    const typed = [address.street, address.city].filter((part) => part.trim() !== '').join(', ');
    const api = this.#api();
    const place = await api.places(typed).then((places) => places[0] ?? null).catch(() => null);
    if (place === null) {
      throw new CommerceError('not_found', `Chowdeck could not place "${typed}"; a street and area are what it geocodes`, { address: typed });
    }
    const geometry = await api.details(String(place.id));
    if (geometry === null) {
      throw new CommerceError('store_unavailable', `Chowdeck found "${place.pretty}" but stated no coordinates for it`, { place: place.pretty });
    }
    const created = await api.createAddress({
      placeId: String(place.id),
      street: address.street.trim() === '' ? place.pretty : address.street,
      pretty: geometry.formatted === '' ? place.pretty : geometry.formatted,
      latitude: geometry.latitude,
      longitude: geometry.longitude,
      city: geometry.city === '' ? address.city : geometry.city,
      state: geometry.state === '' ? address.state : geometry.state,
      country: geometry.country === '' ? 'Nigeria' : geometry.country,
      area: geometry.city === '' ? address.city : geometry.city,
    });
    const vendorId = (lines[0] as { vendorId: number }).vendorId;
    const cart = await api.createCart({
      vendorId,
      items: lines.map((line) => ({ itemId: line.productId, quantity: line.quantity })),
      addressId: created.id,
    });
    if (cart.issues.length > 0) {
      throw new CommerceError('not_found', cart.issues[0] as string, { issues: cart.issues, item: advertised[0]?.title ?? null });
    }
    const vendor = await api.vendor(vendorId, created.id).catch(() => null);
    const currency = (cart.currency || this.#currency) as Money['currency'];
    const subtotal = priceOf(cart.total, currency);
    if (subtotal === null) {
      throw new CommerceError('store_unavailable', 'the store kept no total for this basket');
    }
    const minimum = vendor?.minimumOrder ?? null;
    if (minimum !== null && cart.total < minimum) {
      throw new CommerceError(
        'invalid_input',
        `${vendor?.name ?? 'This shop'} has a minimum order of ${(minimum / 100).toFixed(0)} ${currency}; this basket is ${(cart.total / 100).toFixed(0)} ${currency}`,
        { minimum, basket: cart.total },
      );
    }
    const zero: Money = { currency, units: 0 };
    const delivery = priceOf(vendor?.deliveryPrice ?? undefined, currency);
    const total = addMoney(subtotal, delivery ?? zero);
    const first = advertised[0] as { itemId: string; title: string; quantity: number; unitPrice: Money | null };
    const quantity = advertised.reduce((count, line) => count + line.quantity, 0);
    const now = this.#now;
    return {
      merchant: this.id,
      itemId: first.itemId,
      title: advertised.length === 1
        ? (vendor === null ? first.title : `${first.title} — ${vendor.name}`)
        : `${advertised.length} items${vendor === null ? '' : ` from ${vendor.name}`}`,
      quantity: first.quantity,
      unitPrice: first.unitPrice ?? priceOf(Math.round(subtotal.units / Math.max(quantity, 1)), currency) ?? subtotal,
      subtotal,
      fees: { delivery: delivery ?? zero, service: zero, other: [] },
      total,
      totalIsFinal: delivery !== null,
      paymentMethod: 'vaulted_card',
      mode: 'browser',
      delivery: { summary: `${address.city}, ${address.state}`, targetHash: hashTerms(address) },
      createdAt: now,
      expiresAt: now + (this.#options.quoteTtlSeconds ?? 90) * 1000,
      ...(advertised.length > 1
        ? {
            lines: advertised.map((line) => ({
              itemId: line.itemId,
              title: line.title,
              quantity: line.quantity,
              unitPrice: line.unitPrice ?? zero,
            })),
          }
        : {}),
    };
  }

  async #quoteOnWeb(request: QuoteRequest, context: MerchantContext): Promise<QuoteTerms> {
    if (request.delivery.type !== 'address') {
      throw new CommerceError(
        'invalid_input',
        'Chowdeck geocodes an address by text, so a browser quote needs a delivery address; a latitude and longitude cannot be used here',
      );
    }
    // Handoff honours the store's own payment options; browser mode has exactly one,
    // the vault card. Refusing here is the same promise #109 made for that path —
    // never quietly pay with something the person did not choose — and 'card' is
    // accepted because a card is what this rail is.
    if (request.paymentMethod !== undefined && request.paymentMethod.trim().toLowerCase() !== 'card') {
      throw new CommerceError(
        'merchant_unsupported',
        `browser mode pays with the vault card; ${request.paymentMethod} is the store's own option and needs handoff mode`,
        { asked: request.paymentMethod, offered: ['card'] },
      );
    }
    // A basket is the same shop's cart filled with several lines; the store's cart is
    // one shop's cart, so a basket that spans shops is refused rather than split.
    const asked = request.items !== undefined && request.items.length > 0
      ? request.items
      : [{ itemId: request.itemId, quantity: request.quantity }];
    if (asked.length > 10) {
      throw new CommerceError('invalid_input', 'a Chowdeck basket holds up to 10 lines');
    }
    const lines: Array<{ vendorId: number; productId: number; quantity: number }> = [];
    for (const line of asked) {
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 20) {
        throw new CommerceError('invalid_input', 'quantity must be a whole number from 1 to 20');
      }
      const parsed = parseChowdeckItemId(line.itemId);
      lines.push({ ...parsed, quantity: line.quantity });
    }
    const vendorId = (lines[0] as { vendorId: number }).vendorId;
    if (lines.some((line) => line.vendorId !== vendorId)) {
      throw new CommerceError(
        'invalid_input',
        'one Chowdeck cart holds one shop, so a basket has to come from the same vendor; quote each shop separately',
      );
    }
    const advertised: Array<{ itemId: string; title: string; quantity: number; unitPrice: Money | null; currency: string; category: string }> = [];
    for (const line of lines) {
      const found = await this.#advertised(line.vendorId, line.productId, context, 'web');
      if (found.name.trim() === '') {
        throw new CommerceError('store_unavailable', 'the catalogue did not name this item, and the store finds it by name');
      }
      advertised.push({
        itemId: chowdeckItemId(line.vendorId, line.productId),
        title: found.name.trim(),
        quantity: line.quantity,
        unitPrice: found.price,
        currency: found.currency || this.#currency,
        category: found.category,
      });
    }
    const first = advertised[0] as { itemId: string; title: string; quantity: number; unitPrice: Money | null; currency: string };
    if (this.#options.mcp !== true) {
      // The store keeps a guest's cart on its own server, so the basket is priced by
      // the store itself in seconds. The page is only needed when that refuses.
      try {
        return await this.#quoteOnApi(request, lines, advertised, context);
      } catch (error: unknown) {
        const refused = error instanceof CommerceError ? error.code : 'store_unavailable';
        if (refused !== 'store_unavailable') throw error;
      }
    }
    const currency = first.currency as Money['currency'];
    const address = request.delivery.address;
    const typed = [address.street, address.city].filter((part) => part.trim() !== '').join(', ');
    // The store geocodes text, so the address is resolved to the place it knows
    // before the browser types anything: an address it cannot place is named here,
    // with the address in the message, instead of failing inside the page.
    const place = this.#options.mcp === true
      ? null
      : await this.#api().places(typed).then((places) => places[0] ?? null).catch(() => null);
    const typedAddress = place?.pretty ?? typed;
    const now = this.#now;
    const catalogueSubtotal = advertised.reduce<Money | null>((sum, line) => {
      if (line.unitPrice === null) return sum;
      const lineTotal: Money = { currency, units: line.unitPrice.units * line.quantity };
      return sum === null ? lineTotal : addMoney(sum, lineTotal);
    }, null);

    // The cart is the only place the basket survives, so the run that fills it is
    // kept: startOrder opens the same cart instead of an empty one.
    const priced = await this.#provider().run(this.#scope(context, true), async (run) => {
      await setWebAddress(run, typedAddress, { origin: this.#origin, timeoutMs: this.#webTimeout });
      // A cart from an earlier run is still in the profile; a basket fills its own.
      await clearWebCart(run, { timeoutMs: this.#webTimeout });
      // The item id carries the shop, so the shop's own page is opened directly
      // rather than searched for by a product name the store does not search by.
      // Only the website catalogue knows a shop's page; with the MCP on, the store is
      // found by what it sells, which is the path that fixture models.
      const shopVendor = this.#options.mcp === true ? null : await this.#api().vendor(vendorId).catch(() => null);
      let shop: string | null = shopVendor === null ? null : vendorUrl(shopVendor);
      if (shop !== null) {
        await run.open(shop);
        await run.page.waitForTimeout(1_500);
      }
      for (const line of advertised) {
        let added = false;
        // Every line of a basket comes from the same shop, so its page is tried
        // first and the store is only searched again when the item is not there.
        if (shop !== null) {
          await run.open(shop);
          added = await addWebItem(run, line.title, line.quantity, { timeoutMs: this.#webTimeout, category: line.category });
        }
        if (!added) {
          const pages = await searchWebVendors(run, line.title, { origin: this.#origin, timeoutMs: this.#webTimeout });
          if (pages.length === 0) {
            throw new CommerceError('not_found', 'the store listed no vendor selling this item', { item: line.title.slice(0, 80) });
          }
          for (const page of pages.slice(0, 3)) {
            await run.open(page);
            if (await addWebItem(run, line.title, line.quantity, { timeoutMs: this.#webTimeout, category: line.category })) {
              shop = page;
              added = true;
              break;
            }
          }
        }
        if (!added) {
          throw new CommerceError('not_found', 'none of the vendors the store listed sell this item under its catalogue name', {
            item: line.title.slice(0, 80),
          });
        }
      }
      const cart = await readWebCart(run);
      if (cart.subtotal === null) {
        throw new CommerceError('store_unavailable', 'the store kept no cart after the basket was added', {
          observed: cart.text.slice(-300),
        });
      }
      const checkout = await openWebCheckout(run, { origin: this.#origin, timeoutMs: this.#webTimeout });
      if (checkout.total === null) {
        throw new CommerceError('store_unavailable', 'the checkout page stated no total', {
          observed_url: run.page.url(),
          wall: checkout.wall,
        });
      }
      // The page is what a person would pay, so a difference from the catalogue is
      // recorded rather than corrected: the customer is told the page's number.
      if (catalogueSubtotal !== null && checkout.subtotal !== null && checkout.subtotal.units !== catalogueSubtotal.units) {
        await run.audit('price_mismatch', {
          lines: advertised.length,
          catalogue: catalogueSubtotal.units,
          store: checkout.subtotal.units,
        });
      }
      // The cart lives in the profile, so the profile is what is kept: the order
      // step opens this cart rather than an empty one.
      await run.saveSession(this.#sessionTtl);
      return { checkout, cartSubtotal: cart.subtotal, total: checkout.total };
    });

    const checkout = priced.checkout;
    const zero: Money = { currency, units: 0 };
    const subtotal = checkout.subtotal ?? catalogueSubtotal ?? priced.cartSubtotal;
    const delivery = checkout.delivery ?? zero;
    const service = checkout.service ?? zero;
    const quantity = advertised.reduce((count, line) => count + line.quantity, 0);
    const terms: QuoteTerms = {
      merchant: this.id,
      itemId: first.itemId,
      title: advertised.length === 1
        ? (checkout.vendor === null ? first.title : `${first.title} — ${checkout.vendor}`)
        : `${advertised.length} items${checkout.vendor === null ? '' : ` from ${checkout.vendor}`}`,
      quantity: first.quantity,
      unitPrice: first.unitPrice ?? priceOf(Math.round(subtotal.units / Math.max(quantity, 1)), currency) ?? subtotal,
      subtotal,
      fees: { delivery, service, other: [] },
      total: priced.total,
      totalIsFinal: checkout.delivery !== null,
      paymentMethod: 'vaulted_card',
      mode: 'browser',
      delivery: { summary: `${address.city}, ${address.state}`, targetHash: hashTerms(address) },
      createdAt: now,
      expiresAt: now + (this.#options.quoteTtlSeconds ?? 90) * 1000,
      ...(advertised.length > 1
        ? {
            lines: advertised.map((line) => ({
              itemId: line.itemId,
              title: line.title,
              quantity: line.quantity,
              unitPrice: line.unitPrice ?? zero,
            })),
          }
        : {}),
    };
    return terms;
  }

  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    if (request.terms.mode === 'browser') return this.#orderOnWeb(request, context);
    return this.#orderOnHandoff(request, context);
  }

  /**
   * The order placed for the person, paid from their own Chowdeck wallet.
   *
   * The store's own flow is prepare-then-confirm: preparing states the quote and a
   * short-lived fingerprint, and confirming is what creates and pays the order. The
   * person has already approved this ceiling on our page, so confirming here is the
   * step they approved — and the app asks them for their PIN to release the money.
   * The fingerprint is passed back exactly as the store stated it: a quote that
   * changed under us is refused by the store rather than paid at a new price.
   */
  async #orderOnHandoff(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    const { vendorId, productId } = parseChowdeckItemId(request.terms.itemId);
    const client = await this.#client(context);
    try {
      const address = await this.#address(client, context.city);
      const items = [{ item_id: productId, quantity: request.terms.quantity, type: 'menu' }];
      await client.callTool('update_cart', { vendor_id: vendorId, address_id: address.id, items }).catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : '';
        if (!/cart/i.test(message)) throw error;
        await client.callTool('create_cart', { vendor_id: vendorId, address_id: address.id, items });
      });
      const cart = toolData<CartRow>(await client.callTool('get_cart', { vendor_id: vendorId }), 'get_cart');
      const currency = cart.currency ?? this.#currency;
      const subtotal = priceOf(cart.total_price, currency);
      if (subtotal === null) throw new CommerceError('store_unavailable', 'the cart stated no total');
      // The instrument the quote named, so the person pays the way they were told.
      const wanted = request.terms.paymentMethod.startsWith(`${CHOWDECK_MERCHANT}:`)
        ? request.terms.paymentMethod.slice(CHOWDECK_MERCHANT.length + 1)
        : undefined;
      const option = await this.#paymentOption(client, subtotal.units, currency, wanted);
      const prepared = toolData<Record<string, unknown>>(
        await client.callTool('prepare_checkout', {
          cart_id: cart.id,
          address_id: address.id,
          payment_method: option.method,
          ...(option.id !== undefined ? { payment_method_id: option.id } : {}),
        }),
        'prepare_checkout',
      );
      const checkoutId = prepared.checkout_id ?? prepared.id;
      const quote = (prepared.quote ?? {}) as Record<string, unknown>;
      const fingerprint = quote.fingerprint ?? prepared.fingerprint;
      if (typeof checkoutId !== 'string' || checkoutId === '' || typeof fingerprint !== 'string' || fingerprint === '') {
        throw new CommerceError('store_unavailable', 'the store prepared no checkout to confirm', {
          prepared: Object.keys(prepared).slice(0, 8),
        });
      }
      const confirmed = toolData<Record<string, unknown>>(
        await client.callTool('confirm_checkout', { checkout_id: checkoutId, fingerprint, confirmed: true }),
        'confirm_checkout',
      );
      const orderId = confirmed.order_id ?? confirmed.id ?? confirmed.order?.toString?.() ?? checkoutId;
      return { merchantOrderId: String(orderId) };
    } finally {
      await client.close();
    }
  }

  /**
   * Paying Chowdeck's own checkout with the card in the vault.
   *
   * Chowdeck takes cards through its checkout's own processor — Paystack — so the
   * form is the processor's and the injection searches frames. Only Chowdeck's own
   * pay control is clicked, and the order PIN the store shows afterwards is read
   * back with the result: a delivery PIN the person never sees is an order they
   * cannot receive.
   */
  async payByCard(
    order: StoredOrder,
    context: MerchantContext,
    vault: CardVault,
  ): Promise<CardCheckoutResult> {
    return this.#provider().run(this.#scope(context, true), async (run) => {
      const url = order.checkoutUrl ?? `${this.#origin}${CHOWDECK_STORE_PATH}/checkout`;
      await run.open(url);
      // The card fields render only once the card option is chosen.
      const cardOption = run.page
        .getByRole('button', { name: /pay with card|card payment|debit.{0,3}credit card|^card$/i })
        .first();
      if ((await cardOption.count().catch(() => 0)) > 0) {
        await cardOption.click({ timeout: 5_000 }).catch(() => undefined);
        await run.page.waitForTimeout(1_500);
      }
      const result = await payByCard({
        run,
        vault,
        order,
        domain: new URL(url).hostname,
        submit: async () => {
          const pay = run.page
            .getByRole('button', { name: /pay now|place order|complete order|make payment|confirm order|pay ₦/i })
            .first();
          if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 10_000 }).catch(() => undefined);
          await run.page.waitForTimeout(4_000);
        },
      });
      if (result.kind !== 'paid') return result;
      const orderPin = await readOrderPin(run);
      await run.audit('order_pin_read', { order: order.id, found: orderPin !== null });
      return { ...result, orderPin };
    });
  }

  /**
   * The cart the quote filled, taken as far as the store will let a browser go.
   *
   * Past the checkout page the store wants a verified phone, or an account whose own
   * payment methods it can offer; either way the next move is the person's. What is
   * handed back here is the wall, named — never a pretend order.
   */
  async #orderOnWeb(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    parseChowdeckItemId(request.terms.itemId);
    return this.#provider().run(this.#scope(context, true), async (run) => {
      const checkout = await openWebCheckout(run, { origin: this.#origin, timeoutMs: this.#webTimeout });
      if (checkout.blocked !== null) {
        await run.audit('checkout_blocked', { blocked: checkout.blocked });
        throw new CommerceError('merchant_blocked', `Chowdeck's checkout refused the browser: ${checkout.blocked}`, {
          observed_url: run.page.url(),
          blocked: checkout.blocked,
        });
      }
      if (checkout.items === null || checkout.total === null) {
        throw new CommerceError('store_unavailable', 'the checkout page held no cart to pay for', {
          observed_url: run.page.url(),
        });
      }
      if (checkout.wall === 'login') {
        throw this.#loginRequired('the store offers its payment methods only to a signed-in account');
      }
      if (checkout.wall === 'phone') {
        throw this.#loginRequired(
          "the checkout verifies a guest by phone, and the check it runs behind that refused this browser; a linked sign-in carries the account's own number instead",
        );
      }
      await run.saveSession(this.#sessionTtl);
      await run.audit('checkout_reached', { total: checkout.total.units, options: checkout.paymentOptions });
      return { merchantOrderId: `browser_${hashTerms(request.terms).slice(0, 20)}`, url: run.page.url() };
    });
  }

  #loginRequired(detail: string): CommerceError {
    const handoff = this.loginHandoff();
    return new CommerceError('approval_required', `${detail}; the person signs in once at chowdeck.com and links that session`, {
      login_required: true,
      login_url: handoff.url,
      reconnect_url: handoff.url,
      link_session: {
        method: 'POST',
        path: `/v1/sessions/${this.id}`,
        body: { storage_state: '<Playwright storage state from the signed-in browser>' },
      },
    });
  }

  /**
   * The login handoff. The store's own checkout is the only place a card exists, and
   * it wants an account for the payment step; the person signs in themselves and we
   * keep only the browser state that produces, encrypted and expiring.
   */
  loginHandoff(): LoginHandoff {
    return {
      url: `${this.#origin}${CHOWDECK_STORE_PATH}/login`,
      instructions:
        'Open Chowdeck, click Login and sign in with your own phone number and the code Chowdeck sends you. Then export the browser storage state and POST it to /v1/sessions/chowdeck. Never send a password, PIN or one-time code.',
    };
  }

  async linkSession(state: unknown, context: MerchantContext): Promise<LinkedSession> {
    const provider = this.#provider();
    if (!provider.link) throw new CommerceError('merchant_unsupported', 'this browser provider cannot keep a linked login');
    return provider.link(this.#scope(context, true), state, this.#sessionTtl);
  }

  async unlinkSession(context: MerchantContext): Promise<boolean> {
    const provider = this.#provider();
    if (!provider.unlink) return false;
    return provider.unlink(this.#scope(context, true));
  }

  async getStatus(): Promise<MerchantStatus | null> {
    // Every status read needs an order id the person's own checkout produced.
    return null;
  }
}
