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
  /** What the search itself matched, when the store states it inline. */
  readonly products: readonly WebProduct[];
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

  async #json(path: string): Promise<unknown> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 20_000);
    try {
      const response = await fetchImpl(`${this.#origin}${path}`, {
        headers: { accept: 'application/json' },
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
        products: this.#products(row.products, id, ''),
      }];
    });
  }

  /** One shop, by its id: the name and the page its own site builds for it. */
  async vendor(vendorId: number): Promise<WebVendor | null> {
    const row = asRecord(await this.#data<unknown>(`/customer/vendor/${vendorId}`));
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
      products: [],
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
