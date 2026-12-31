/**
 * Konga's own two surfaces, the ones its pages call for themselves.
 *
 * The catalogue is server-rendered into the search page's payload — the whole
 * product list, with the price it sells at — so a search is one GET and a parse,
 * not a browser that has to draw for half a minute. The cart is a GraphQL
 * mutation the store answers for a guest, so a basket is one POST and needs no
 * account: `addItemToCart` mints a `cart_id` and states the subtotal, the total
 * and each line's own price.
 *
 * Shapes, from the live site rather than the docs:
 * - the search page carries `self.__next_f.push([1,"…"])` chunks whose joined
 *   text holds `"products":[{ sku, name, brand, price, special_price, url_key,
 *   image_thumbnail, stock: { in_stock }, seller: { name } }]`;
 * - `POST https://api.konga.com/v1/graphql` wants `x-app-source: kongavthree` and
 *   `x-app-version: 2.0`, and answers `{ data: { addItemToCart: { cart_id,
 *   amounts: [{ amount, code, title }], items: [{ products: [...] }], messages } } }`;
 * - prices are naira, so they are read at the currency's own precision.
 */
import { CommerceError } from '../../core/errors.ts';
import { parseMoney, type Money } from '../../core/money.ts';

export const KONGA_WEB_ORIGIN = 'https://www.konga.com';
export const KONGA_API_ORIGIN = 'https://api.konga.com';

export interface KongaWebApiOptions {
  readonly webOrigin?: string;
  readonly apiOrigin?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** A product as the search page states it. */
export interface KongaWebProduct {
  readonly sku: number;
  readonly name: string;
  readonly brand: string;
  readonly price: Money | null;
  readonly url: string;
  readonly image: string;
  readonly inStock: boolean;
  readonly seller: string;
}

/** The store's own cart, which is what it prices. */
export interface KongaWebCart {
  readonly id: number;
  readonly subtotal: Money | null;
  readonly total: Money | null;
  readonly items: ReadonlyArray<{
    readonly sku: number;
    readonly name: string;
    readonly quantity: number;
    readonly price: Money | null;
  }>;
  /** What the store says about the basket, such as a line it can no longer sell. */
  readonly messages: readonly string[];
}

/** The cart fields every call asks for, so one parser reads them all. */
const CART_FIELDS = `cart_id amounts { amount code title } items { products { sku name price subtotal requested_quantity is_in_stock } } messages`;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Naira as the store writes it, at the currency's own precision. */
function naira(value: unknown): Money | null {
  const amount = asNumber(value);
  if (amount === null || amount <= 0) return null;
  try {
    return parseMoney(amount.toFixed(2), 'NGN');
  } catch {
    return null;
  }
}

export class KongaWebApi {
  readonly #options: KongaWebApiOptions;

  constructor(options: KongaWebApiOptions = {}) {
    this.#options = options;
  }

  get #web(): string {
    return (this.#options.webOrigin ?? KONGA_WEB_ORIGIN).replace(/\/$/, '');
  }

  get #api(): string {
    return (this.#options.apiOrigin ?? KONGA_API_ORIGIN).replace(/\/$/, '');
  }

  async #fetch(url: string, init: RequestInit): Promise<Response> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 25_000);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error: unknown) {
      const said = error instanceof Error ? error.message : 'the store did not answer';
      throw new CommerceError('store_unavailable', `Konga did not answer: ${said}`, { url: url.split('?')[0] });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The products a search states, best first.
   *
   * The page renders its own list into the payload, so the answer is whatever the
   * store put there — never a price this service composed.
   */
  async search(query: string, limit = 10): Promise<KongaWebProduct[]> {
    const clean = query.trim();
    if (clean === '') throw new CommerceError('invalid_input', 'a Konga search needs a product word');
    const response = await this.#fetch(`${this.#web}/search?search=${encodeURIComponent(clean)}`, {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      },
    });
    if (!response.ok) {
      throw new CommerceError('store_unavailable', `Konga answered ${response.status} for that search`, { status: response.status });
    }
    const html = await response.text();
    return this.#productsOf(html).slice(0, limit);
  }

  /** The product list the search page rendered, read out of its own payload. */
  #productsOf(html: string): KongaWebProduct[] {
    const chunks = [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)].flatMap((match) => {
      try {
        return [JSON.parse(match[1] as string) as string];
      } catch {
        return [];
      }
    });
    const payload = chunks.join('');
    const at = payload.indexOf('"products":');
    if (at < 0) return [];
    const start = payload.indexOf('[', at);
    if (start < 0) return [];
    let depth = 0;
    for (let index = start; index < payload.length; index += 1) {
      const character = payload[index];
      if (character === '"') {
        index += 1;
        while (index < payload.length && payload[index] !== '"') {
          if (payload[index] === '\\') index += 1;
          index += 1;
        }
        continue;
      }
      if (character === '[') depth += 1;
      if (character !== ']') continue;
      depth -= 1;
      if (depth !== 0) continue;
      let listed: unknown;
      try {
        listed = JSON.parse(payload.slice(start, index + 1));
      } catch {
        return [];
      }
      return (Array.isArray(listed) ? listed : []).flatMap((entry) => {
        const product = this.#listedProduct(asRecord(entry));
        return product === null ? [] : [product];
      });
    }
    return [];
  }

  /** One product as the store's own search payload or product field states it. */
  #listedProduct(product: Record<string, unknown>): KongaWebProduct | null {
    const sku = asNumber(product.sku);
    const name = asString(product.name);
    if (sku === null || name === '') return null;
    const slug = asString(product.url_key);
    const stock = asRecord(product.stock);
    return {
      sku,
      name,
      brand: asString(product.brand),
      // What it sells at: the special price when the store states one.
      price: naira(product.special_price) ?? naira(product.price),
      url: slug === '' ? `${this.#web}/product/${sku}` : `${this.#web}/product/${slug}`,
      image: asString(product.image_thumbnail),
      inStock: stock.in_stock !== false,
      seller: asString(asRecord(product.seller).name),
    };
  }

  /**
   * One product by its Konga id, read from the same product field the product
   * page asks for. Null when the store no longer lists it.
   */
  async product(productId: number): Promise<KongaWebProduct | null> {
    const body = await this.#post(`{ product(product_id: ${productId}) { sku name brand price special_price url_key image_thumbnail stock { in_stock } seller { name } } }`);
    const said = (body.errors ?? []).map((error) => asString(error.message)).filter((message) => message !== '');
    if (said.length > 0) {
      throw new CommerceError('store_unavailable', `Konga did not state that product: ${said[0]}`, { errors: said });
    }
    const product = body.data?.product;
    // Null is the store saying the listing is gone. A body with no product
    // field did not answer, which is a different fact.
    if (product === null) return null;
    if (typeof product !== 'object') {
      throw new CommerceError('store_unavailable', 'Konga did not state that product', { status: body.status });
    }
    return this.#listedProduct(asRecord(product));
  }

  /** Put a line in the store's cart, which it keeps for a guest as well as an account. */
  async addToCart(input: { readonly sku: number; readonly quantity: number; readonly cartId?: number }): Promise<KongaWebCart> {
    // The store answers a first add with a refusal until it has been asked for a
    // cart once, so the read that primes it comes first and its refusal is the
    // answer we expect.
    if (input.cartId === undefined) await this.#prime();
    const cart = input.cartId === undefined ? '' : `, cart_id: ${input.cartId}`;
    return this.#graphql(`mutation { addItemToCart(sku: ${input.sku}, qty: ${input.quantity}${cart}) { ${CART_FIELDS} } }`, 'addItemToCart');
  }

  async #prime(): Promise<void> {
    try {
      await this.#graphql('{ getCart { cart_id } }', 'getCart');
    } catch {
      // No cart exists yet, which is exactly what the add that follows expects.
    }
  }

  /** The cart the store is holding, with the total it states. */
  async cart(cartId: number): Promise<KongaWebCart> {
    return this.#graphql(`query { getCart(cart_id: ${cartId}) { ${CART_FIELDS} } }`, 'getCart');
  }

  /** The quantity the store should hold for a line, which is how a basket is edited. */
  async setQuantity(input: { readonly cartId: number; readonly sku: number; readonly quantity: number }): Promise<KongaWebCart> {
    return this.#graphql(
      `mutation { updateCartItemQty(sku: ${input.sku}, qty: ${input.quantity}, cart_id: ${input.cartId}) { ${CART_FIELDS} } }`,
      'updateCartItemQty',
    );
  }

  async #post(query: string): Promise<{ status: number; data?: Record<string, unknown>; errors?: Array<{ message?: string }> }> {
    const response = await this.#fetch(`${this.#api}/v1/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        origin: this.#web,
        referer: `${this.#web}/`,
        'x-app-source': 'kongavthree',
        'x-app-version': '2.0',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ query }),
    });
    const body = (await response.json().catch(() => ({}))) as {
      data?: Record<string, unknown>;
      errors?: Array<{ message?: string }>;
    };
    return { status: response.status, ...body };
  }

  async #graphql(query: string, field: string): Promise<KongaWebCart> {
    const body = await this.#post(query);
    const said = (body.errors ?? []).map((error) => asString(error.message)).filter((message) => message !== '');
    const cart = asRecord(body.data?.[field]);
    const id = asNumber(cart.cart_id);
    if (id === null) {
      throw new CommerceError('store_unavailable', `Konga refused the cart: ${said[0] ?? `it answered ${body.status}`}`, {
        status: body.status,
        errors: said,
      });
    }
    const amounts = Array.isArray(cart.amounts) ? cart.amounts.map((entry) => asRecord(entry)) : [];
    const amountOf = (code: string) => naira(amounts.find((entry) => asString(entry.code) === code)?.amount);
    const items = Array.isArray(cart.items) ? cart.items.map((entry) => asRecord(entry)) : [];
    return {
      id,
      subtotal: amountOf('subtotal'),
      total: amountOf('grand_total') ?? amountOf('subtotal'),
      items: items.flatMap((group) => {
        const products = Array.isArray(group.products) ? group.products.map((entry) => asRecord(entry)) : [];
        return products.flatMap((product) => {
          const sku = asNumber(product.sku);
          const name = asString(product.name);
          if (sku === null || name === '') return [];
          return [
            {
              sku,
              name,
              quantity: asNumber(product.requested_quantity) ?? 1,
              price: naira(product.price),
            },
          ];
        });
      }),
      messages: Array.isArray(cart.messages)
        ? cart.messages.map((entry) => asString(asRecord(entry).message) || asString(entry)).filter((message) => message !== '')
        : said,
    };
  }
}
