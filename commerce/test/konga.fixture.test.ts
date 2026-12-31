import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import { KongaAdapter, kongaItemFromUrl } from '../src/merchants/konga/adapter.ts';
import type { KongaWebApi } from '../src/merchants/konga/webapi.ts';
import { kongaItemId, kongaProductPath, parseCard, parseCart, parseProduct } from '../src/merchants/konga/parse.ts';
import { PlaywrightProvider, SessionStore } from '../src/browser/session.ts';
import { AdapterRegistry, MemorySearchCache } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { createApiServer } from '../src/api/server.ts';

let server: Server;
let origin: string;
let directory: string;
let browser: Browser;
let provider: PlaywrightProvider;
let sessionStore: SessionStore;
let key: Buffer;

const context = { userId: 'user-one', city: 'Enugu', device: 'desktop' as const };

const CARD = (sku: string, slug: string, body: string) =>
  `<a data-test-id="product-card" data-test-product-sku="${sku}" href="/product/${slug}?cid=1">${body}</a>`;

const searchPage = (cards: string) =>
  `<!doctype html><html><head><title>Search results | Konga</title></head><body><div>${cards}</div></body></html>`;

const productPage = (title: string, price: string, was: string, buttons: string, extra = '') =>
  `<!doctype html><html><head><title>${title} | Konga</title></head><body>
    <div>${title}</div>
    <div>Product Code: 6665365</div>
    <div>₦${price}</div>
    <div>₦${was}</div>
    <div>Same Day Delivery Available in: Lagos, Abuja</div>
    ${extra}
    ${buttons}
  </body></html>`;

const buyButtons = '<button>Add to Cart</button><button>Buy Now</button>';

const cartPage = (empty: boolean) =>
  `<!doctype html><html><head><title>Cart | Konga</title></head><body>
    <div>Cart Overview</div>
    ${
      empty
        ? '<div>Your cart is empty</div><div>Start Shopping</div>'
        : `<div>QASA High Power Blender &amp; Grinder - 2L</div>
           <div>₦115,000</div>
           <div>Subtotal ₦115,000</div>
           <div>Delivery ₦4,499</div>
           <div>Total ₦119,499</div>
           <button onclick="location.href='/checkout'">Proceed to Checkout</button>`
    }
  </body></html>`;

const checkoutPage = () =>
  `<!doctype html><html><head><title>Checkout | Konga</title></head><body>
    <div>Delivery address</div>
    <button>Pay with card</button>
    <form onsubmit="event.preventDefault();document.title='Paid | Konga';">
      <input name="cardnumber" autocomplete="cc-number" />
      <input name="expiry" autocomplete="cc-exp" />
      <input name="cvc" autocomplete="cc-csc" />
      <button>Pay Now</button>
    </form>
  </body></html>`;

const loginPage = () =>
  `<!doctype html><html><head><title>Login | Konga</title></head><body>
    <form method="post" action="/account/login">
      <input id="username" name="username" autocomplete="username" />
      <input id="password" name="password" type="password" autocomplete="current-password" />
      <button type="submit">Login</button>
    </form>
  </body></html>`;

const accountPage = () =>
  `<!doctype html><html><head><title>My Account | Konga</title></head><body>
    <div>My Account</div><div>Sign out</div>
  </body></html>`;

function adapter(cache = new MemorySearchCache()) {
  return new KongaAdapter({ provider, origin, cache, cacheTtlSeconds: 900, readTimeoutMs: 2_000, productTimeoutMs: 2_000 });
}

/** The cookie the fixture store treats as a signed-in Konga account. */
function linkedSession() {
  return {
    cookies: [
      {
        name: 'konga-session',
        value: 'yes',
        domain: new URL(origin).hostname,
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax' as const,
      },
    ],
    origins: [],
  };
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-konga-'));
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const send = (body: string) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(body);
    };
    if (url.pathname === '/search') {
      const query = url.searchParams.get('search') ?? '';
      if (query === 'challenge') {
        return send('<!doctype html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>');
      }
      if (query === 'nothing-matches-this') return send(searchPage('No products found'));
      return send(
        searchPage(
          [
            CARD(
              '6665365',
              'qasa-high-power-blender-and-grinder-2l-6665365',
              '<div><span>-4%</span></div><div>QASA High Power Blender &amp; Grinder - 2L</div><div>₦115,000</div><div>₦120,000</div><div>Same Day Delivery, Lagos</div><div>Sold by: Konga</div>',
            ),
            CARD(
              '777',
              'oraimo-20000mah-power-bank-777',
              '<div>Oraimo 20000mAh Power Bank</div><div>₦35,300</div><div>Sold by: Konga</div>',
            ),
          ].join(''),
        ),
      );
    }
    const signedIn = (request.headers.cookie ?? '').includes('konga-session=yes');
    if (url.pathname === '/cart') return send(cartPage(!signedIn));
    if (url.pathname === '/checkout') return send(checkoutPage());
    if (url.pathname === '/account/login') {
      if (request.method === 'POST') {
        response.writeHead(302, {
          'set-cookie': 'konga-session=yes; Path=/; HttpOnly; SameSite=Lax',
          location: '/account',
        });
        response.end();
        return;
      }
      return send(loginPage());
    }
    if (url.pathname === '/account') return send(accountPage());
    if (url.pathname.startsWith('/product/')) {
      // The shell Konga serves when its own product field has nothing for that id:
      // the title and the footer, and no product panel at all.
      if (url.pathname.includes('7061854')) {
        return send('<!doctype html><html><head><title>Product Details | Konga</title></head><body><div>Product Details</div><div>Delivery &amp; Returns</div></body></html>');
      }
      if (url.pathname.includes('out-of-stock')) {
        return send(
          productPage('Empty Shelf Kettle', '12,000', '15,000', '<button disabled>Add to Cart</button><button disabled>Buy Now</button>', '<div>Out of Stock</div>'),
        );
      }
      return send(productPage('QASA High Power Blender &amp; Grinder - 2L', '115,000', '120,000', buyButtons));
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fixture store did not start');
  origin = `http://127.0.0.1:${address.port}`;
  key = randomBytes(32);
  browser = await chromium.launch({ headless: true });
  sessionStore = new SessionStore(path.join(directory, 'sessions'), key);
  provider = new PlaywrightProvider({
    launch: async () => browser,
    auditDir: path.join(directory, 'audit'),
    store: sessionStore,
    headless: true,
    allowLocalhttp: true,
  });
});

after(async () => {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

describe('konga item ids', async () => {
  it('carries the product path the page links to', async () => {
    const id = kongaItemId('/product/qasa-high-power-blender-and-grinder-2l-6665365?cid=1');
    assert.equal(id, 'konga:qasa-high-power-blender-and-grinder-2l-6665365');
    assert.equal(kongaProductPath(id), '/product/qasa-high-power-blender-and-grinder-2l-6665365');
    assert.equal(kongaItemFromUrl('https://www.konga.com/product/qasa-high-power-blender-and-grinder-2l-6665365?cid=1'), id);
    assert.equal(kongaItemFromUrl('https://www.konga.com/cart'), null);
    assert.throws(() => kongaProductPath('jumia:abc'), /starts with konga:/);
  });
});

describe('konga card parsing', async () => {
  it('reads the title, the price and the was-price off the card text', async () => {
    const card = parseCard({
      href: '/product/qasa-high-power-blender-and-grinder-2l-6665365?cid=1',
      sku: '6665365',
      text: '-4% QASA High Power Blender & Grinder - 2L ₦115,000 ₦120,000 Same Day Delivery, Lagos Sold by: Konga',
      image: 'https://cdn.example/blender.png',
    });
    assert.ok(card);
    assert.equal(card.title, 'QASA High Power Blender & Grinder - 2L');
    assert.deepEqual(card.price, { currency: 'NGN', units: 11_500_000 });
    assert.deepEqual(card.wasPrice, { currency: 'NGN', units: 12_000_000 });
    assert.equal(card.delivery, 'Same Day Delivery, Lagos');
    assert.equal(card.seller, 'Konga');
    assert.equal(card.available, true);
    assert.equal(card.url, `https://www.konga.com/product/qasa-high-power-blender-and-grinder-2l-6665365?cid=1`);
  });

  it('refuses a card with no price rather than inventing one', async () => {
    assert.equal(parseCard({ href: '/product/x-1', sku: '1', text: 'Something ₦', image: '' }), null);
    assert.equal(parseCard({ href: '', sku: '1', text: 'Thing ₦1,000', image: '' }), null);
  });

  it('reads a product page and its buy controls', async () => {
    const product = parseProduct(
      {
        title: 'QASA High Power Blender & Grinder - 2L | Konga',
        name: 'QASA High Power Blender & Grinder - 2L',
        prices: ['115,000', '120,000'],
        buttons: [{ text: 'Add to Cart', disabled: false }, { text: 'Buy Now', disabled: false }],
        delivery: 'Same Day Delivery Available in: Lagos, Abuja',
        image: '',
        outOfStock: false,
      },
      'konga:qasa-6665365',
    );
    assert.equal(product.title, 'QASA High Power Blender & Grinder - 2L');
    assert.deepEqual(product.price, { currency: 'NGN', units: 11_500_000 });
    assert.equal(product.available, true);
    assert.equal(product.delivery, 'Same Day Delivery Available in: Lagos, Abuja');
  });

  it('takes the panel name over a generic document title', async () => {
    const product = parseProduct(
      {
        title: 'Product Details | Konga',
        name: 'High Power Blender & Grinder - 2L',
        prices: ['115,000', '120,000'],
        buttons: [{ text: 'Add to Cart', disabled: false }],
        delivery: '',
        image: '',
        outOfStock: false,
      },
      'konga:qasa-6665365',
    );
    assert.equal(product.title, 'High Power Blender & Grinder - 2L');
    assert.equal(product.available, true);
  });

  it('treats a page with no enabled buy control as unbuyable', async () => {
    const product = parseProduct(
      {
        title: 'Empty Shelf Kettle | Konga',
        name: 'Empty Shelf Kettle',
        prices: ['12,000'],
        buttons: [{ text: 'Add to Cart', disabled: true }, { text: 'Buy Now', disabled: true }],
        delivery: '',
        image: '',
        outOfStock: true,
      },
      'konga:empty-shelf-kettle-out-of-stock-1',
    );
    assert.equal(product.available, false);
    assert.equal(product.delivery, null);
  });
});

describe('konga adapter over a local store', async () => {
  it('reads exact prices from the results page and caches them', async () => {
    const konga = adapter();
    const first = await konga.search({ query: 'blender', limit: 5 }, context);
    assert.equal(first.cached, false);
    assert.equal(first.items.length, 2);
    const [blender, powerBank] = first.items;
    assert.ok(blender && powerBank);
    assert.equal(blender.title, 'QASA High Power Blender & Grinder - 2L');
    assert.deepEqual(blender.price, { currency: 'NGN', units: 11_500_000 });
    assert.equal(blender.merchant, 'konga');
    assert.equal(blender.id, 'konga:qasa-high-power-blender-and-grinder-2l-6665365');
    assert.deepEqual(powerBank.price, { currency: 'NGN', units: 3_530_000 });

    const second = await konga.search({ query: 'blender', limit: 5 }, context);
    assert.equal(second.cached, true);
  });

  it('tells a search with no results apart from an unreadable page', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.search({ query: 'nothing-matches-this', limit: 5 }, context),
      (error: Error & { code?: string; details?: { product_cards?: number; observed_url?: string } }) => {
        assert.equal(error.code, 'not_found');
        assert.equal(error.details?.product_cards, 0);
        assert.match(error.details?.observed_url ?? '', /\/search\?search=/);
        return true;
      },
    );
  });

  it('names a bot challenge instead of calling it an empty search', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.search({ query: 'challenge', limit: 5 }, context),
      (error: Error & { code?: string; details?: { challenge?: string } }) => {
        assert.equal(error.code, 'merchant_blocked');
        assert.equal(error.details?.challenge, 'just a moment...');
        return true;
      },
    );
  });

  it('reads the item page the search linked to', async () => {
    const konga = adapter();
    const detail = await konga.item('konga:qasa-high-power-blender-and-grinder-2l-6665365', context);
    assert.equal(detail.title, 'QASA High Power Blender & Grinder - 2L');
    assert.deepEqual(detail.price, { currency: 'NGN', units: 11_500_000 });
    assert.equal(detail.url, `${origin}/product/qasa-high-power-blender-and-grinder-2l-6665365`);
    assert.deepEqual(detail.variants, []);
  });

  it('quotes the price the page states and leaves the total open for Konga to finish', async () => {
    const konga = adapter();
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 2,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: '9 Ogui Road', city: 'Enugu', state: 'Enugu' } },
      },
      context,
    );
    assert.deepEqual(terms.unitPrice, { currency: 'NGN', units: 11_500_000 });
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 23_000_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 0 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 23_000_000 });
    assert.equal(terms.totalIsFinal, false);
    assert.equal(terms.paymentMethod, 'merchant_checkout');
    assert.equal(terms.mode, 'handoff');
    assert.equal(terms.delivery.summary, 'Enugu, Enugu');
    assert.match(terms.delivery.targetHash, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(terms.expiresAt > terms.createdAt);
  });

  it('refuses an impossible quantity instead of guessing', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.quote(
        {
          itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
          quantity: 11,
          mode: 'handoff',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
        },
        context,
      ),
      /quantity must be a whole number from 1 to 10/,
    );
  });

  it('refuses to quote an item the page says cannot be bought', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.quote(
        {
          itemId: 'konga:empty-shelf-kettle-out-of-stock-1',
          quantity: 1,
          mode: 'handoff',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
        },
        context,
      ),
      /cannot be bought on Konga right now/,
    );
  });

  it('quotes a listing whose page drew no panel from the store’s own product field', async () => {
    const konga = new KongaAdapter({
      provider,
      origin,
      cache: new MemorySearchCache(),
      cacheTtlSeconds: 900,
      readTimeoutMs: 2_000,
      productTimeoutMs: 2_000,
      api: {
        product: async (sku: number) => sku === 7061854
          ? {
              sku,
              name: 'A1965 A2179 Laptop Replacement Battery For Macbook Air 13',
              brand: 'Maxgear',
              price: parseMoney('62000.00', 'NGN'),
              url: `${origin}/product/a1965-laptop-replacement-battery-for-macbook-air-13-7061854`,
              image: 'https://files.example/battery.png',
              inStock: true,
              seller: 'Keysource technology',
            }
          : null,
      } as unknown as KongaWebApi,
    });
    const terms = await konga.quote(
      {
        itemId: 'konga:a1965-laptop-replacement-battery-for-macbook-air-13-7061854',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      context,
    );
    assert.equal(terms.title, 'A1965 A2179 Laptop Replacement Battery For Macbook Air 13');
    assert.deepEqual(terms.unitPrice, { currency: 'NGN', units: 6_200_000 });
    assert.equal(terms.totalIsFinal, false);
  });

  it('says a listing is no longer on the store when neither its page nor its product field states it', async () => {
    const konga = new KongaAdapter({
      provider,
      origin,
      cache: new MemorySearchCache(),
      cacheTtlSeconds: 900,
      readTimeoutMs: 2_000,
      productTimeoutMs: 2_000,
      api: { product: async () => null } as unknown as KongaWebApi,
    });
    await assert.rejects(
      konga.quote(
        {
          itemId: 'konga:a1965-laptop-replacement-battery-for-macbook-air-13-7061854',
          quantity: 1,
          mode: 'handoff',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
        },
        context,
      ),
      (error: unknown) => {
        const said = error as { code?: string; message?: string; details?: { say_this?: string } };
        assert.equal(said.code, 'not_found');
        assert.match(said.message ?? '', /no longer on the store/);
        assert.match(String(said.details?.say_this ?? ''), /no longer on the store/);
        return true;
      },
    );
  });

  it('hands the login over instead of filling a guest cart in handoff mode', async () => {
    const konga = adapter();
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      context,
    );
    await assert.rejects(
      konga.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        context,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean; reconnect_url?: string; needs?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        assert.equal(error.details?.needs, 'signin');
        assert.match(error.details?.reconnect_url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/account\/login$/);
        return true;
      },
    );
  });

  it('fills the cart in the linked session and hands the cart page over, and reads no status of its own', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'handoff-cart-user' };
    await konga.linkSession(linkedSession(), user);
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      user,
    );
    const ref = await konga.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
      user,
    );
    assert.match(ref.merchantOrderId, /^cart_/);
    assert.equal(ref.url, `${origin}/cart`);
    assert.equal(await konga.getStatus(ref, context), null);
    await konga.unlinkSession(user);
  });

  it('hands the login over when the linked session is logged out on Konga', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'stale-session-user' };
    // A session the store no longer treats as signed in: the cart comes back empty.
    await konga.linkSession(
      {
        cookies: [
          {
            name: 'konga-session',
            value: 'no',
            domain: new URL(origin).hostname,
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: 'Lax' as const,
          },
        ],
        origins: [],
      },
      user,
    );
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      user,
    );
    await assert.rejects(
      konga.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        user,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        return true;
      },
    );
    await konga.unlinkSession(user);
  });

  it('hands the login over when only a guest session was saved earlier', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'guest-session-user' };
    // A session saved by a guest cart run (or before sign-in tracking existed):
    // it resumes, but it is not a login and must not be treated as one.
    await sessionStore.save(user.userId, {
      state: { cookies: [], origins: [] },
      expiresAt: Date.now() + 3_600_000,
      city: user.city,
      device: user.device,
    });
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      user,
    );
    await assert.rejects(
      konga.startOrder(
        { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
        user,
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        return true;
      },
    );
    await konga.unlinkSession(user);
  });

  it('keeps a linked session signed in after a browser quote', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'signed-in-cart-user' };
    await konga.linkSession(linkedSession(), user);
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'browser',
        delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: '9 Ogui Road', city: 'Enugu', state: 'Enugu' } },
      },
      user,
    );
    assert.equal(terms.mode, 'handoff');
    assert.equal((await sessionStore.load(user.userId))?.signedIn, true);
    await konga.unlinkSession(user);
  });

  it('reads a cart by its labels, and a cart with no delivery line is not final', async () => {
    const full = parseCart({
      text: 'Cart Overview QASA Blender ₦115,000 Subtotal ₦115,000 Delivery ₦4,499 Total ₦119,499',
      empty: false,
    });
    assert.deepEqual(full.subtotal, { currency: 'NGN', units: 11_500_000 });
    assert.deepEqual(full.delivery, { currency: 'NGN', units: 449_900 });
    assert.deepEqual(full.total, { currency: 'NGN', units: 11_949_900 });

    const bare = parseCart({ text: 'Cart Overview Total ₦115,000', empty: false });
    assert.equal(bare.delivery, null);
    assert.deepEqual(bare.total, { currency: 'NGN', units: 11_500_000 });
  });

  it('fills the cart with the linked session and quotes the totals the cart states', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'linked-cart-user' };
    const linked = await konga.linkSession(linkedSession(), user);
    assert.ok(linked.expiresAt > linked.savedAt);

    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'browser',
        delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: '9 Ogui Road', city: 'Enugu', state: 'Enugu' } },
      },
      user,
    );
    assert.equal(terms.mode, 'handoff');
    // The person pays on Konga's own page. The vault does not type a card here.
    assert.equal(terms.paymentMethod, 'merchant_checkout');
    assert.equal(terms.title, 'QASA High Power Blender & Grinder - 2L');
    assert.deepEqual(terms.unitPrice, { currency: 'NGN', units: 11_500_000 });
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 11_500_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 449_900 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 11_949_900 });
    assert.equal(terms.totalIsFinal, true);
    assert.equal(await konga.unlinkSession(user), true);
  });

  it('hands the login over instead of quoting a cart the store will not keep', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.quote(
        {
          itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
          quantity: 1,
          mode: 'browser',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
        },
        { ...context, userId: 'no-session-user' },
      ),
      (error: Error & { code?: string; details?: { login_required?: boolean; reconnect_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        assert.match(error.details?.reconnect_url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/account\/login$/);
        assert.equal((error.details as { needs?: string }).needs, 'signin');
        assert.doesNotMatch(JSON.stringify(error.details), /storage_state/);
        return true;
      },
    );
  });

  it('reaches checkout on the linked session and hands back its url', async () => {
    const konga = adapter();
    const user = { ...context, userId: 'linked-checkout-user' };
    await konga.linkSession(linkedSession(), user);
    const terms = await konga.quote(
      {
        itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        quantity: 1,
        mode: 'browser',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
      },
      user,
    );
    const ref = await konga.startOrder(
      { terms: { ...terms, mode: 'browser' }, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
      user,
    );
    assert.match(ref.merchantOrderId, /^browser_/);
    assert.equal(ref.url, `${origin}/checkout`);
    await konga.unlinkSession(user);
  });

  it('declares the store rail and both modes, and nothing that pays through us', async () => {
    const konga = adapter();
    // Konga takes payment on its own checkout; no processor holds a charge for it.
    assert.deepEqual(konga.rails, ['bank_transfer']);
    assert.deepEqual(konga.modes, ['handoff']);
    assert.deepEqual(konga.allowlist, ['www.konga.com', 'konga.com']);
    assert.match(konga.loginHandoff().url, /\/account\/login$/);
    assert.match(konga.loginHandoff().instructions, /Never send a password, PIN or one-time code/i);
    assert.doesNotMatch(konga.loginHandoff().instructions, /export the browser storage state/i);
  });
});

describe('konga sign-in through the API', async () => {
  it('resumes a session signed in on mobile for a desktop handoff buy', async () => {
    const konga = adapter();
    const registry = new AdapterRegistry();
    registry.register(konga);
    const db = new Store(path.join(directory, 'api.db'));
    const developer = await db.registerDeveloper({ name: 'Konga API', testMode: true });
    const caps = {
      perOrder: parseMoney('500000.00', 'NGN'),
      daily: parseMoney('1000000.00', 'NGN'),
      weekly: parseMoney('2000000.00', 'NGN'),
      monthly: parseMoney('5000000.00', 'NGN'),
    };
    const api = createApiServer({
      store: db,
      registry,
      userSalt: 'u'.repeat(40),
      approvalSecret: 'a'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test',
      caps: () => caps,
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const post = (pathname: string, body: unknown) =>
      fetch(`${base}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': developer.apiKey },
        body: JSON.stringify(body),
      });
    try {
      const userRef = 'photon:+2348000000000';
      // The sign-in link is made with device: 'mobile' and a city the buy will not
      // name; the login belongs to the account, so the desktop handoff buy resumes it.
      const made = await post('/v1/sessions/konga/signin', { user_ref: userRef, city: 'Lagos', device: 'mobile' });
      assert.equal(made.status, 200, await made.clone().text());
      const link = (await made.json()) as { signin_url: string };
      const token = link.signin_url.split('/').pop() as string;
      const signed = await post(`/signin/konga/${token}`, { username: 'ada@example.com', password: 'secret' });
      const signedText = await signed.clone().text();
      assert.equal(signed.status, 200, signedText);
      assert.equal((JSON.parse(signedText) as { signed_in: boolean }).signed_in, true);

      const quoted = await post('/v1/quote', {
        item_id: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
        mode: 'handoff',
        delivery: { type: 'coordinates', latitude: 6.5, longitude: 7.5 },
        user_ref: userRef,
      });
      const quotedText = await quoted.clone().text();
      assert.equal(quoted.status, 200, quotedText);
      const quote = JSON.parse(quotedText) as { quote_id: string };

      const ordered = await post('/v1/orders', {
        quote_id: quote.quote_id,
        max_spend: { amount: '500000.00', currency: 'NGN' },
        idempotency_key: 'konga-signin-mobile-1',
        user_ref: userRef,
      });
      const orderedText = await ordered.clone().text();
      assert.equal(ordered.status, 201, orderedText);
      const order = JSON.parse(orderedText) as { order_id: string };

      const placed = await post(`/v1/orders/${order.order_id}/place`, { user_ref: userRef });
      const placedText = await placed.clone().text();
      assert.equal(placed.status, 200, placedText);
      const placedBody = JSON.parse(placedText) as { status: string; cart_url?: string; login_required?: boolean };
      assert.equal(placedBody.login_required, undefined, 'the signed-in session was resumed, not refused');
      assert.equal(placedBody.status, 'awaiting_payment');
      assert.equal(placedBody.cart_url, `${origin}/cart`);
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await db.close();
    }
  });
});
