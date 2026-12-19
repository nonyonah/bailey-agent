/**
 * Chowdeck's own website API, the one chowdeck.com calls for itself.
 *
 * The MCP is the store's agent surface and answers only for a connected account.
 * This is the surface the site's own pages read, and it answers a guest: a place
 * by name, the shops that deliver there, and each shop's menu with its prices.
 * That is what makes a search work with no connection at all — and what makes the
 * place decide the answer, which is how a search for Enugu stops returning Abuja.
 *
 * Shapes, from the live site rather than the docs:
 * - `/place/autocomplete/json` answers `{ predictions: [{ description, place_id }] }`
 *   and that `place_id` is the `address_id` every other call wants;
 * - `/customer/search/product` answers shops, not products, despite its name;
 * - `/customer/vendor/<id>/menu-category/summary` answers categories holding
 *   `items`, each with `price` in kobo.
 */
import { CommerceError } from '../../core/errors.ts';

export const CHOWDECK_API_ORIGIN = 'https://api.chowdeck.com';

export interface ChowdeckWebApiOptions {
  readonly origin?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** A place the store geocoded, which is what every catalogue call is priced against. */
export interface WebPlace {
  readonly id: number;
  readonly pretty: string;
  /** True when the store geocoded a street rather than the city's outline. */
  readonly street: boolean;
}

export interface WebVendor {
  readonly id: number;
  readonly name: string;
  readonly slug: string;
  readonly type: string;
  readonly location: string;
  readonly isOpen: boolean;
  readonly currency: string;
  readonly logo: string;
  /** What the store charges to deliver from this shop to the address it was asked about. */
  readonly deliveryPrice: number | null;
  readonly minimumOrder: number | null;
  /** What the search itself matched, when the store states it inline. */
  readonly products: readonly WebProduct[];
}

/** A place the store geocoded, with the coordinates an address needs. */
export interface WebGeometry {
  readonly latitude: number;
  readonly longitude: number;
  readonly formatted: string;
  readonly city: string;
  readonly state: string;
  readonly country: string;
}

/** The store's own cart, which is what it prices. */
export interface WebCart {
  readonly id: number;
  readonly guestId: string;
  readonly total: number;
  readonly currency: string;
  /** What the store says is wrong with it, such as an item that went out of stock. */
  readonly issues: readonly string[];
}

export interface WebProduct {
  readonly id: number;
  readonly vendorId: number;
  readonly name: string;
  readonly units: number;
  readonly currency: string;
  readonly image: string;
  readonly inStock: boolean;
  /** The shelf the store files it under, which is the chip the page shows it behind. */
  readonly category: string;
}

interface Envelope<T> {
  readonly status?: string;
  readonly message?: string;
  readonly data?: T | null;
}

/** The store's own complaints about a cart, as sentences. */
function issuesOf(raw: unknown): string[] {
  const packs = Array.isArray(raw) ? raw : [];
  return packs.flatMap((pack) => {
    const issues = Array.isArray(asRecord(pack).issues) ? (asRecord(pack).issues as unknown[]) : [];
    return issues.flatMap((issue) => {
      const said = asString(asRecord(issue).message);
      return said === '' ? [] : [said];
    });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asId(value: unknown): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export class ChowdeckWebApi {
  readonly #options: ChowdeckWebApiOptions;
  /** Places are geocodes, so one answer per spelling is enough for a process. */
  readonly #places = new Map<string, WebPlace[]>();

  constructor(options: ChowdeckWebApiOptions = {}) {
    this.#options = options;
  }

  get #origin(): string {
    return (this.#options.origin ?? CHOWDECK_API_ORIGIN).replace(/\/$/, '');
  }

  async #send(path: string, body: unknown): Promise<unknown> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 20_000);
    try {
      const response = await fetchImpl(`${this.#origin}${path}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const said = await response.text().catch(() => '');
        throw new CommerceError('store_unavailable', `Chowdeck refused ${path.split('?')[0]}: ${said.slice(0, 200)}`, { status: response.status });
      }
      return await response.json();
    } catch (error: unknown) {
      if (error instanceof CommerceError) throw error;
      const said = error instanceof Error ? error.message : 'the store did not answer';
      throw new CommerceError('store_unavailable', `Chowdeck's website did not answer: ${said}`, { path: path.split('?')[0] });
    } finally {
      clearTimeout(timer);
    }
  }

  async #json(path: string, headers: Record<string, string> = {}): Promise<unknown> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 20_000);
    try {
      const response = await fetchImpl(`${this.#origin}${path}`, {
        headers: { accept: 'application/json', ...headers },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new CommerceError('store_unavailable', `Chowdeck answered ${response.status}`, { path: path.split('?')[0] });
      }
      return await response.json();
    } catch (error: unknown) {
      if (error instanceof CommerceError) throw error;
      const said = error instanceof Error ? error.message : 'the store did not answer';
      throw new CommerceError('store_unavailable', `Chowdeck's website did not answer: ${said}`, { path: path.split('?')[0] });
    } finally {
      clearTimeout(timer);
    }
  }

  async #data<T>(path: string): Promise<T | null> {
    const body = asRecord(await this.#json(path)) as Envelope<T>;
    return body.data ?? null;
  }

  /**
   * The places a person might mean by what they said, best first.
   *
   * A bare city geocodes to the city itself, which the store prices nothing
   * against; a street and area geocodes to something it delivers to. Both are
   * returned so the caller can ask the store which one has shops.
   */
  async places(query: string): Promise<WebPlace[]> {
    const clean = query.trim();
    if (clean === '') {
      throw new CommerceError('invalid_input', 'a Chowdeck search needs a place to deliver to; pass the person’s city, and their street or area when you know it');
    }
    const cached = this.#places.get(clean.toLowerCase());
    if (cached !== undefined) return cached;
    const body = asRecord(await this.#json(`/place/autocomplete/json?input=${encodeURIComponent(clean)}`));
    const predictions = Array.isArray(body.predictions) ? body.predictions : [];
    const places = predictions.flatMap((entry) => {
      const prediction = asRecord(entry);
      const id = asId(prediction.place_id);
      if (id === null) return [];
      const types = Array.isArray(prediction.types) ? prediction.types.map((type) => asString(type)) : [];
      return [{ id, pretty: asString(prediction.description) || clean, street: !types.includes('locality') && !types.includes('political') }];
    });
    if (places.length === 0) {
      throw new CommerceError('not_found', `Chowdeck could not place "${clean}"; a street and area are what it geocodes`, { query: clean });
    }
    // A street answers first: the city itself is the one place the store will not deliver to.
    places.sort((left, right) => Number(right.street) - Number(left.street));
    this.#places.set(clean.toLowerCase(), places);
    return places;
  }

  #products(raw: unknown, vendorId: number, category: string): WebProduct[] {
    return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
      const item = asRecord(entry);
      const id = asId(item.id);
      const name = asString(item.name);
      const units = asId(item.price);
      if (id === null || name === '' || units === null) return [];
      const images = Array.isArray(item.images) ? item.images : [];
      const shelf = asString(asRecord(item.category).name) || category;
      return [{
        id,
        vendorId: asId(item.vendor_id) ?? vendorId,
        name,
        units,
        currency: asString(item.currency) || 'NGN',
        image: asString(item.image) || asString(asRecord(images[0]).path),
        inStock: item.in_stock !== false,
        category: shelf,
      }];
    });
  }

  /** The shops the store matched for a query, in the order it ranked them. */
  async vendors(addressId: number, query: string): Promise<WebVendor[]> {
    const rows = await this.#data<unknown[]>(`/customer/search/product?address_id=${addressId}&query=${encodeURIComponent(query)}`);
    return (Array.isArray(rows) ? rows : []).flatMap((entry) => {
      const row = asRecord(entry);
      const id = asId(row.id);
      const name = asString(row.name);
      if (id === null || name === '') return [];
      return [{
        id,
        name,
        slug: asString(row.slug),
        type: asString(row.vendor_type),
        location: asString(row.location),
        isOpen: row.is_open === true,
        currency: asString(row.currency) || 'NGN',
        logo: asString(row.logo_url),
        deliveryPrice: asId(row.delivery_price),
        minimumOrder: asId(row.minimum_order_amount),
        products: this.#products(row.products, id, ''),
      }];
    });
  }

  /** One shop, by its id: the name, the page its own site builds for it, and its delivery fee. */
  async vendor(vendorId: number, addressId?: number): Promise<WebVendor | null> {
    const query = addressId === undefined ? '' : `?address_id=${addressId}`;
    const row = asRecord(await this.#data<unknown>(`/customer/vendor/${vendorId}${query}`));
    const id = asId(row.id) ?? vendorId;
    const name = asString(row.name);
    if (name === '') return null;
    return {
      id,
      name,
      slug: asString(row.slug),
      type: asString(row.vendor_type),
      location: asString(row.location),
      isOpen: row.is_open !== false,
      currency: asString(row.currency) || 'NGN',
      logo: asString(row.logo_url),
      deliveryPrice: asId(row.delivery_price),
      minimumOrder: asId(row.minimum_order_amount),
      products: [],
    };
  }

  /** The coordinates and components an address is created from. */
  async details(placeId: string): Promise<WebGeometry | null> {
    const body = asRecord(await this.#json(`/place/details/json?placeid=${encodeURIComponent(placeId)}&fields=geometry,formatted_address,address_components`));
    const result = asRecord(body.result);
    const location = asRecord(asRecord(result.geometry).location);
    const latitude = Number(location.lat);
    const longitude = Number(location.lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    const component = (type: string): string => {
      const list = Array.isArray(result.address_components) ? result.address_components : [];
      const hit = list.map((entry) => asRecord(entry)).find((entry) => Array.isArray(entry.types) && (entry.types as unknown[]).includes(type));
      return asString(hit?.long_name);
    };
    return {
      latitude,
      longitude,
      formatted: asString(result.formatted_address),
      city: component('locality') || component('sublocality') || component('administrative_area_level_2'),
      state: component('administrative_area_level_1'),
      country: component('country'),
    };
  }

  /** The store's own address record, which is what a cart and a delivery fee hang off. */
  async createAddress(input: {
    readonly placeId: string;
    readonly street: string;
    readonly pretty: string;
    readonly latitude: number;
    readonly longitude: number;
    readonly city: string;
    readonly state: string;
    readonly country: string;
    readonly area?: string;
  }): Promise<{ id: number; pretty: string }> {
    const body = await this.#send('/customer/address', {
      place_id: input.placeId,
      house_no: '',
      street: input.street,
      pretty_name: input.pretty,
      longitude: input.longitude,
      latitude: input.latitude,
      city: input.city,
      state: input.state,
      country: input.country,
      area: input.area ?? input.city,
    });
    const data = asRecord(asRecord(body).data);
    const id = asId(data.id);
    if (id === null) throw new CommerceError('store_unavailable', 'the store did not keep the delivery address it was given');
    return { id, pretty: asString(data.pretty_name) || input.pretty };
  }

  /**
   * Fill the store's own cart.
   *
   * The cart lives on the store's server for a guest as well as an account — the
   * guest is named by the id the store answers with, and every later read carries
   * it — so a basket is priced by the store in seconds rather than by driving its
   * page.
   */
  async createCart(input: {
    readonly vendorId: number;
    readonly items: ReadonlyArray<{ readonly itemId: number; readonly quantity: number }>;
    readonly addressId?: number;
  }): Promise<WebCart> {
    const body = asRecord(await this.#send('/customer/cart', {
      source: 'web',
      app_version: '3.0.7',
      vendor_id: input.vendorId,
      items: input.items.map((line) => ({ item_id: line.itemId, quantity: line.quantity, type: 'menu' })),
      class: 'delivery',
      ...(input.addressId === undefined ? {} : { address_id: input.addressId }),
    }));
    const data = asRecord(body.data);
    const id = asId(data.id);
    if (id === null) throw new CommerceError('store_unavailable', 'the store did not keep the cart it was given');
    const cart: WebCart = {
      id,
      guestId: asString(data.guest_id),
      total: asId(data.total_price) ?? 0,
      currency: asString(data.currency) || 'NGN',
      issues: issuesOf(data.validation_result),
    };
    // The written cart states its lines but not always its total, so the cart is read
    // back the way the site reads it before anything is priced.
    return cart.total > 0 ? cart : this.cart(input.vendorId, cart.guestId);
  }

  /** The cart the store is holding for this guest, with the total it states. */
  async cart(vendorId: number, guestId: string): Promise<WebCart> {
    const body = asRecord(await this.#json(`/customer/cart/vendor/${vendorId}`, { 'x-guest-id': guestId }));
    const data = asRecord(body.data);
    const id = asId(data.id);
    if (id === null) throw new CommerceError('store_unavailable', 'the store kept no cart for this basket');
    return {
      id,
      guestId: asString(data.guest_id) || guestId,
      total: asId(data.total_price) ?? 0,
      currency: asString(data.currency) || 'NGN',
      issues: issuesOf(data.validation_result),
    };
  }

  /**
   * Everything a shop sells, with the price it states for each item.
   *
   * The menu endpoint is the whole shelf — a big supermarket lists thousands of
   * items — while the category summary is a preview of a few hundred. A quote is
   * for one item out of the whole shop, so the whole shop is read, and the summary
   * is only a fallback for a shop whose menu endpoint says nothing.
   */
  async menu(vendorId: number): Promise<WebProduct[]> {
    const items = await this.#data<unknown[]>(`/customer/vendor/${vendorId}/menu`).catch(() => null);
    if (Array.isArray(items) && items.length > 0) {
      return this.#products(items, vendorId, '');
    }
    const categories = await this.#data<unknown[]>(`/customer/vendor/${vendorId}/menu-category/summary`);
    return (Array.isArray(categories) ? categories : []).flatMap((entry) => {
      const listed = Array.isArray(asRecord(entry).items) ? (asRecord(entry).items as unknown[]) : [];
      return this.#products(listed, vendorId, asString(asRecord(entry).name));
    });
  }
}
