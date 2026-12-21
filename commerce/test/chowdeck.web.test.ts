/**
 * Chowdeck's website, over a fixture store and a fake MCP.
 *
 * The store here is drawn the way chowdeck.com/store draws itself: an address is
 * typed in and geocoded before anything can be browsed, a vendor is found by what
 * it sells, the cart lives in the page, and the checkout is where a phone number
 * is asked for. What a fixture cannot prove is what a real checkout does once that
 * number is verified — which is why the browser path hands the wall to the person
 * instead of pretending to be past it.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import { ChowdeckAdapter } from '../src/merchants/chowdeck/adapter.ts';
import { parseOrderPin } from '../src/merchants/chowdeck/web.ts';
import type { CardVault } from '../src/payments/vault.ts';
import type { StoredOrder } from '../src/core/store.ts';
import { parseCheckout, vendorPaths } from '../src/merchants/chowdeck/web.ts';
import { PlaywrightProvider, SessionStore } from '../src/browser/session.ts';

let store: Server;
let mcp: Server;
let origin: string;
let endpoint: string;
let directory: string;
let browser: Browser;
let provider: PlaywrightProvider;

const context = { userId: 'user-hash-1', city: 'Lagos', device: 'desktop' as const };
const ITEM = 'chowdeck:160308:4603940';
const PRODUCT = 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS';
const address = { name: 'Ada', phone: '08000000000', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

/** The store's own script: a cart in the page, an address the visitor picks. */
const STORE_SCRIPT = `<script>
(function () {
  const money = (units) => '₦' + (units / 100).toLocaleString('en-US');
  const cart = () => JSON.parse(localStorage.getItem('fixture_cart') || '[]');
  const keep = (items) => { localStorage.setItem('fixture_cart', JSON.stringify(items)); draw(); };
  function draw() {
    const items = cart();
    const lines = document.getElementById('cart-lines');
    if (lines) {
      lines.innerHTML = items.length === 0
        ? 'Your cart is empty'
        : items.map((item) => '<div>' + item.name + '</div><div>' + money(item.price) + '</div><div>' + item.quantity + '</div>').join('');
      document.getElementById('cart-subtotal').textContent = money(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
      document.getElementById('cart-count').textContent = String(items.reduce((sum, item) => sum + item.quantity, 0));
    }
    const summary = document.getElementById('summary');
    if (summary) {
      const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
      const count = items.reduce((sum, item) => sum + item.quantity, 0);
      summary.innerHTML =
        '<div>Sub-total (' + count + ' item' + (count === 1 ? '' : 's') + ')</div><div>' + money(subtotal) + '</div>' +
        '<div>Delivery Fee</div><div>₦0</div>' +
        '<div>Service Fee</div><div>₦0</div>' +
        '<div>Total</div><div>' + money(subtotal) + '</div>';
    }
    document.querySelectorAll('[data-add]').forEach((button) => {
      const name = button.getAttribute('data-add');
      const price = Number(button.getAttribute('data-price'));
      button.onclick = () => {
        const items = cart();
        const found = items.find((item) => item.name === name);
        if (found) found.quantity += 1;
        else items.push({ name: name, price: price, quantity: 1 });
        keep(items);
        button.outerHTML = '<button data-more="' + name + '">+</button>';
        bindMore();
      };
    });
    bindMore();
  }
  function bindMore() {
    document.querySelectorAll('[data-more]').forEach((button) => {
      const name = button.getAttribute('data-more');
      button.onclick = () => {
        const items = cart();
        const found = items.find((item) => item.name === name);
        if (!found) return;
        found.quantity += 1;
        keep(items);
      };
    });
  }
  const stored = localStorage.getItem('customer_address');
  if (stored) {
    const parsed = JSON.parse(stored);
    const pick = document.getElementById('pick');
    if (pick) pick.textContent = 'Delivery to ' + parsed.pretty_name;
  }
  const pick = document.getElementById('pick');
  const panel = document.getElementById('address-panel');
  if (pick && panel) {
    pick.onclick = () => { panel.hidden = false; };
    let chosen = null;
    const input = document.getElementById('addr-input');
    input.oninput = () => {
      const known = ['12 Admiralty Way, Lekki Phase 1, Lagos', '1 Admiralty Road, Lekki Phase 1, Lagos'];
      const hits = known.filter((entry) => entry.toLowerCase().includes(input.value.toLowerCase()) && input.value.trim() !== '');
      document.getElementById('suggestions').innerHTML = hits
        .map((entry) => '<span class="flex items-center gap-3"><span class="block flex-1">' + entry + '</span></span>')
        .join('');
      document.querySelectorAll('#suggestions span.flex-1').forEach((span) => {
        span.onclick = () => { chosen = span.textContent; };
      });
    };
    document.getElementById('save').onclick = () => {
      if (!chosen) return;
      localStorage.setItem('customer_address', JSON.stringify({ id: 17038010, street: chosen, pretty_name: chosen, city: 'Lekki', state: 'Lagos' }));
      panel.hidden = true;
      document.getElementById('pick').textContent = 'Delivery to ' + chosen;
    };
  }
  const clear = document.getElementById('clear-cart');
  if (clear) clear.onclick = () => { localStorage.setItem('fixture_cart', '[]'); draw(); };
  const go = document.getElementById('to-checkout');
  if (go) go.onclick = () => { window.location.href = '/store/checkout'; };
  draw();
})();
</script>`;

const drawer = `<aside id="cart">
  <div>YOUR CART FROM</div>
  <div id="cart-count">0</div>
  <div id="cart-lines">Your cart is empty</div>
  <div>Subtotal</div><div id="cart-subtotal">₦0</div>
  <button id="clear-cart">Clear Cart</button>
  <button id="to-checkout">Continue to checkout</button>
</aside>`;

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title} | Chowdeck</title></head><body><header><div>DELIVERY TO</div><button id="pick">Select an address</button></header>
  <div id="address-panel" hidden>
    <div>Delivery address</div>
    <input id="addr-input" placeholder="Enter a new address" type="search" name="search">
    <div id="suggestions"></div>
    <button id="save">Save new address</button>
    <button>Login to save address</button>
  </div>
  <main>${body}</main>
  ${drawer}
  ${STORE_SCRIPT}
  </body></html>`;

const storefront = () => page('Store', '<div>Select an address to discover what’s available near you</div>');

const searchResults = () =>
  page(
    'Search',
    `<div>ashabi</div>
     <a href="/store/agungi/restaurants/ashabi-canteen">Ashabibokotor food canteen</a>
     <a href="/store/section/favourites">Favourites</a>
     <a href="/store/lekki/restaurants/another-vendor">Another vendor</a>`,
  );

const vendorPage = () =>
  page(
    'Panarottis Pizza - Orchid',
    `<div>HOME</div><div>RESTAURANTS</div><div>Panarottis Pizza - Orchid</div>
     <div id="menu">
       <div class="card"><div>Flatbread Standard</div><div>Garlic or herb flatbread baked to perfection.</div><div>₦2,900</div><button data-add="Flatbread Standard" data-price="290000">Add</button></div>
       <div class="card"><div>${PRODUCT}</div><div>Noodles, eggs and plantain.</div><div>₦4,500</div><button data-add="${PRODUCT}" data-price="450000">Add</button></div>
     </div>`,
  );

const guestCheckout = () =>
  page(
    'Checkout',
    `<a href="/store">Back to vendor</a>
     <h1>Checkout</h1>
     <div>Delivery</div><div>Pickup</div><div>PIN required for delivery</div>
     <div>12 Admiralty Way, Lekki Phase 1, Lagos</div><div>Delivery address</div>
     <div>Contact Details</div>
     <div>COUNTRY*</div><div>🇳🇬</div><div>PHONE NUMBER*</div><div>+234</div><button>Verify</button>
     <div>Order Summary</div><div>P</div><div>Panarottis Pizza - Orchid</div><div>1 item</div><div>Edit</div>
     <div>${PRODUCT}</div><div>₦4,500</div>
     <div id="summary"></div>`,
  );

const paidCheckout = () =>
  page(
    'Checkout',
    `<a href="/store">Back to vendor</a>
     <h1>Checkout</h1>
     <div>Delivery</div><div>Pickup</div>
     <div>12 Admiralty Way, Lekki Phase 1, Lagos</div><div>Delivery address</div>
     <div>Order Summary</div><div>P</div><div>Panarottis Pizza - Orchid</div><div>1 item</div><div>Edit</div>
     <div id="summary"></div>
     <div>Payment</div><div>Wallet</div><div>Pay with card</div><button>Place order</button>`,
  );

/** The checkout with the processor's own card fields, and the PIN after paying. */
const cardCheckout = () =>
  page(
    'Checkout',
    `<a href="/store">Back to vendor</a>
     <h1>Checkout</h1>
     <div>12 Admiralty Way, Lekki Phase 1, Lagos</div><div>Delivery address</div>
     <div>Order Summary</div><div>P</div><div>Panarottis Pizza - Orchid</div><div>1 item</div>
     <div>Sub-total (1 item)</div><div>₦4,500</div><div>Total</div><div>₦4,500</div>
     <div>Payment</div><div>Wallet</div>
     <button>Pay with card</button>
     <form onsubmit="event.preventDefault();location.href='/store/orders/ord_1';">
       <input name="cardnumber" autocomplete="cc-number" />
       <input name="expiry" autocomplete="cc-exp" />
       <input name="cvc" autocomplete="cc-csc" />
       <button>Pay now</button>
     </form>`,
  );

/** What the store shows once it has taken the money: the delivery PIN. */
const orderConfirmation = () =>
  page(
    'Order confirmed',
    `<h1>Order confirmed</h1>
     <div>Panarottis Pizza - Orchid</div>
     <div>Delivery PIN</div><div data-order-pin>4821</div>
     <div>Your rider will ask for this PIN at the door.</div>`,
  );

const loginWall = () =>
  page(
    'Store',
    `<div>Hey there!</div>
     <div>Create an account or log in to access your unique profile and information!</div>
     <button>Log in</button><button>Sign up</button>`,
  );

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-chowdeck-web-'));
  store = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const send = (body: string) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(body);
    };
    const signedIn = (request.headers.cookie ?? '').includes('chowdeck-session=yes');
    if (url.pathname === '/store') return send(storefront());
    if (url.pathname === '/store/search') return send(searchResults());
    if (url.pathname === '/store/checkout') {
      if (url.searchParams.get('wall') === 'login') return send(loginWall());
      if (url.searchParams.get('card') === '1') return send(cardCheckout());
      return send(signedIn ? paidCheckout() : guestCheckout());
    }
    if (url.pathname === '/store/orders/ord_1') return send(orderConfirmation());
    if (/^\/store\/[^/]+\/restaurants\/[^/]+$/.test(url.pathname)) return send(vendorPage());
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
  const storeAddress = store.address();
  if (storeAddress === null || typeof storeAddress === 'string') throw new Error('the fixture store did not start');
  origin = `http://127.0.0.1:${storeAddress.port}`;

  mcp = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'DELETE') {
        response.writeHead(204);
        return response.end();
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      const send = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_1' });
        response.end(JSON.stringify(body));
      };
      if (message.method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } },
        });
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202);
        return response.end();
      }
      if (message.params?.name === 'get_saved_addresses') {
        const data = [{ id: 190644, pretty_name: '12 Admiralty Way, Lekki', city: 'Lekki', state: 'Lagos' }];
        return send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { status: 'success', data } },
        });
      }
      if (message.params?.name === 'get_payment_options') {
        // The account keeps no card at the store: only the wallet is offered.
        const data = [{ type: 'wallet', pretty_name: 'Wallet' }];
        return send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { status: 'success', data } },
        });
      }
      if (message.params?.name === 'get_vendor_catalog') {
        const data = [
          { id: 4603940, name: PRODUCT, price: 450000, currency: 'NGN' },
          { id: 4603941, name: 'Flatbread Standard', price: 290000, currency: 'NGN' },
        ];
        return send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { status: 'success', data } },
        });
      }
      return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
    });
  });
  await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve));
  const mcpAddress = mcp.address();
  if (mcpAddress === null || typeof mcpAddress === 'string') throw new Error('the fake MCP did not start');
  endpoint = `http://127.0.0.1:${mcpAddress.port}/mcp`;

  browser = await chromium.launch({ headless: true });
  provider = new PlaywrightProvider({
    launch: async () => browser,
    auditDir: path.join(directory, 'audit'),
    store: new SessionStore(path.join(directory, 'sessions'), randomBytes(32)),
    headless: true,
    allowLocalhttp: true,
  });
});

after(async () => {
  await browser.close();
  await new Promise<void>((resolve) => store.close(() => resolve()));
  await new Promise<void>((resolve) => mcp.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

function adapter() {
  return new ChowdeckAdapter({
    endpoint,
    origin,
    provider,
    mcp: true,
    tokens: async () => ({ accessToken: 'access-1' }) as never,
    webTimeoutMs: 8_000,
  });
}

/** The cookie the fixture store reads as a signed-in Chowdeck account. */
function linkedSession() {
  return {
    cookies: [
      {
        name: 'chowdeck-session',
        value: 'yes',
        domain: new URL(origin).hostname,
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax' as const,
      },
    ],
    origins: [],
  };
}

/** What a browser quote hands to startOrder. */
function terms() {
  return {
    merchant: 'chowdeck',
    itemId: ITEM,
    title: PRODUCT,
    quantity: 1,
    unitPrice: { currency: 'NGN' as const, units: 450_000 },
    subtotal: { currency: 'NGN' as const, units: 450_000 },
    fees: { delivery: { currency: 'NGN' as const, units: 0 }, service: { currency: 'NGN' as const, units: 0 }, other: [] },
    total: { currency: 'NGN' as const, units: 450_000 },
    totalIsFinal: true,
    paymentMethod: 'vaulted_card' as const,
    mode: 'browser' as const,
    delivery: { summary: 'Lekki, Lagos', targetHash: 'hash' },
    createdAt: Date.now(),
    expiresAt: Date.now() + 90_000,
  };
}

/** The request startOrder is called with, once the quote has been accepted. */
function order() {
  const quoted = terms();
  return { terms: quoted, approvalUrl: 'https://review.invalid/#x', maxSpend: quoted.total, userRefHash: 'u' };
}

describe('chowdeck checkout page parsing', async () => {
  it('reads the totals the page states, by label', () => {
    const checkout = parseCheckout(
      'Checkout\nDelivery\nPickup\nContact Details\nPHONE NUMBER*\n+234\nOrder Summary\nP\nPanarottis Pizza - Orchid\n1 item\nSub-total (1 item)\n₦2,900\nDelivery Fee\n₦0\nService Fee\n₦0\nTotal\n₦2,900',
    );
    assert.equal(checkout.vendor, 'Panarottis Pizza - Orchid');
    assert.equal(checkout.items, 1);
    assert.deepEqual(checkout.subtotal, { currency: 'NGN', units: 290_000 });
    assert.deepEqual(checkout.delivery, { currency: 'NGN', units: 0 });
    assert.deepEqual(checkout.service, { currency: 'NGN', units: 0 });
    assert.deepEqual(checkout.total, { currency: 'NGN', units: 290_000 });
    assert.equal(checkout.wall, 'phone');
    assert.deepEqual(checkout.paymentOptions, []);
    assert.equal(checkout.blocked, null);
  });

  it('names a checkout that offers payment methods, and one that wants a login', () => {
    const paid = parseCheckout('Checkout\n1 item\nSub-total (1 item)\n₦2,900\nTotal\n₦2,900\nPayment\nWallet\nPay with card');
    assert.equal(paid.wall, 'none');
    assert.deepEqual(paid.paymentOptions, ['Wallet', 'Pay with card']);
    const login = parseCheckout('Checkout\nHey there!\nCreate an account or log in to access your unique profile and information!\nLog in');
    assert.equal(login.wall, 'login');
  });

  it('keeps a refusal in the page own words', () => {
    const blocked = parseCheckout('Contact Details\nPHONE NUMBER*\nVerify\nSecurity check failed. Please refresh the page and try again.');
    assert.equal(blocked.blocked, 'Security check failed. Please refresh the page and try again.');
  });

  it('recognises a vendor page and skips the store own sections', () => {
    assert.deepEqual(
      vendorPaths(['/store/section/favourites', '/store/agungi/restaurants/ashabi-canteen', '/store/support', '/store/search?q=x']),
      ['/store/agungi/restaurants/ashabi-canteen'],
    );
  });
});

describe('chowdeck on the store own checkout', async () => {
  it('prices the cart the store keeps, without anyone signed in', async () => {
    const terms = await adapter().quote({ itemId: ITEM, quantity: 1, mode: 'browser', delivery: { type: 'address', address } }, context);
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 450_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 0 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 450_000 });
    assert.equal(terms.totalIsFinal, true);
    assert.equal(terms.paymentMethod, 'vaulted_card');
    assert.equal(terms.mode, 'browser');
    assert.equal(terms.delivery.summary, 'Lekki, Lagos');
  });

  it('adds the quantity the person asked for', async () => {
    const terms = await adapter().quote(
      { itemId: ITEM, quantity: 2, mode: 'browser', delivery: { type: 'address', address } },
      { ...context, userId: 'quantity-user' },
    );
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 900_000 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 900_000 });
  });

  it('fills one shop\'s cart with a basket and prices the whole basket', async () => {
    const terms = await adapter().quote(
      {
        itemId: ITEM,
        quantity: 2,
        items: [
          { itemId: ITEM, quantity: 2 },
          { itemId: 'chowdeck:160308:4603941', quantity: 1 },
        ],
        mode: 'browser',
        delivery: { type: 'address', address },
      },
      { ...context, userId: 'basket-user' },
    );
    assert.deepEqual(terms.lines?.map((line) => [line.title, line.quantity]), [[PRODUCT, 2], ['Flatbread Standard', 1]]);
    assert.equal(terms.title, '2 items from Panarottis Pizza - Orchid');
    assert.equal(terms.quantity, 2);
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 1_190_000 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 1_190_000 });
  });

  it('refuses a basket that spans two shops', async () => {
    await assert.rejects(
      adapter().quote(
        {
          itemId: ITEM,
          quantity: 1,
          items: [
            { itemId: ITEM, quantity: 1 },
            { itemId: 'chowdeck:999:4603941', quantity: 1 },
          ],
          mode: 'browser',
          delivery: { type: 'address', address },
        },
        { ...context, userId: 'basket-split-user' },
      ),
      (error: unknown) => {
        const refused = error as { code?: string; message?: string };
        assert.equal(refused.code, 'invalid_input');
        assert.match(refused.message ?? '', /one shop/);
        return true;
      },
    );
  });

  it('refuses an address the store cannot geocode instead of pricing another', async () => {
    await assert.rejects(
      adapter().quote(
        { itemId: ITEM, quantity: 1, mode: 'browser', delivery: { type: 'address', address: { ...address, street: 'nowhere at all', city: 'zzz' } } },
        { ...context, userId: 'bad-address-user' },
      ),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'not_found');
        assert.match(error.message, /could not find that delivery address/);
        return true;
      },
    );
  });

  it('refuses coordinates, which the store cannot geocode', async () => {
    await assert.rejects(
      adapter().quote(
        { itemId: ITEM, quantity: 1, mode: 'browser', delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } } },
        context,
      ),
      /needs a delivery address/,
    );
  });

  it('pays by card at the store checkout when the account keeps no card there', async () => {
    // The person asked for a card and the store offers only its wallet: the card that
    // pays is the vault's, on the store's own checkout — not a wallet refusal.
    const terms = await adapter().quote(
      { itemId: ITEM, quantity: 1, mode: 'handoff', paymentMethod: 'card', delivery: { type: 'address', address } },
      { ...context, userId: 'card-only-user' },
    );
    assert.equal(terms.mode, 'browser');
    assert.equal(terms.paymentMethod, 'vaulted_card');
    assert.deepEqual(terms.total, { currency: 'NGN', units: 450_000 });
  });

  it('refuses a payment choice browser mode cannot honour, and takes the card it can', async () => {
    await assert.rejects(
      adapter().quote(
        { itemId: ITEM, quantity: 1, mode: 'browser', paymentMethod: 'wallet', delivery: { type: 'address', address } },
        context,
      ),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'merchant_unsupported');
        // The store's own wallet is a handoff; saying which mode it needs is the fix.
        assert.match(error.message, /needs handoff mode/);
        return true;
      },
    );
    const terms = await adapter().quote(
      { itemId: ITEM, quantity: 1, mode: 'browser', paymentMethod: 'card', delivery: { type: 'address', address } },
      { ...context, userId: 'card-choice-user' },
    );
    assert.equal(terms.paymentMethod, 'vaulted_card');
  });

  it('hands the person the phone wall rather than calling it an order', async () => {
    const chowdeck = adapter();
    const signedOut = { ...context, userId: 'guest-order-user' };
    // The order runs against a cart the quote filled, and a guest cart is priced
    // without a sign-in, so the wall is the only thing left to meet.
    await chowdeck.quote({ itemId: ITEM, quantity: 1, mode: 'browser', delivery: { type: 'address', address } }, signedOut);
    await assert.rejects(
      chowdeck.startOrder(
        order(),
        signedOut,
      ),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.login_required, true);
        assert.equal(error.details?.login_url, `${origin}/store/login`);
        return true;
      },
    );
  });

  it('reaches the checkout once the person has linked their sign-in', async () => {
    const chowdeck = adapter();
    const user = { ...context, userId: 'linked-order-user' };
    const linked = await chowdeck.linkSession(linkedSession(), user);
    assert.ok(linked.expiresAt > linked.savedAt);
    await chowdeck.quote({ itemId: ITEM, quantity: 1, mode: 'browser', delivery: { type: 'address', address } }, user);
    const ref = await chowdeck.startOrder(order(), user);
    assert.match(ref.merchantOrderId, /^browser_/);
    assert.equal(ref.url, `${origin}/store/checkout`);
    assert.equal(await chowdeck.unlinkSession(user), true);
  });

  it('pays the checkout with the vault card and hands back the order PIN', async () => {
    const chowdeck = adapter();
    const user = { ...context, userId: 'card-pay-user' };
    await chowdeck.linkSession(linkedSession(), user);
    const vault: CardVault = {
      id: 'agentcard',
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'card_1', nextAction: 'payment_ready' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'card_1' }),
      status: async () => 'paid',
    };
    const stored = {
      id: `ord_${'b'.repeat(24)}`,
      merchant: 'chowdeck',
      title: PRODUCT,
      quantity: 1,
      total: { currency: 'NGN', units: 450_000 },
      maxSpend: { currency: 'NGN', units: 450_000 },
      approval: { challengeId: 'challenge-1', verifiedAt: Date.now(), termsHash: 'hash' },
      checkoutUrl: `${origin}/store/checkout?card=1`,
      userRefHash: 'card-pay-user',
      city: 'Lagos',
      device: 'desktop' as const,
    } as unknown as StoredOrder;

    const result = await chowdeck.payByCard(stored, user, vault);

    assert.equal(result.kind, 'paid');
    if (result.kind === 'paid') {
      assert.equal(result.transactionId, 'card_1');
      assert.ok(result.injection.filled.length > 0);
      // The PIN is what the rider asks for at the door, so it comes back with the payment.
      assert.equal(result.orderPin, '4821');
    }
    await chowdeck.unlinkSession(user);
  });

  it('reads the order PIN off the page, and says nothing when the page states none', () => {
    assert.equal(parseOrderPin('Delivery PIN\n4821\nYour rider will ask for this PIN'), '4821');
    assert.equal(parseOrderPin('Order pin: 731044'), '731044');
    assert.equal(parseOrderPin('Order confirmed. Total ₦4,500'), null);
    // A phone number is not a PIN, however many digits it has.
    assert.equal(parseOrderPin('Call 08031234567 for support'), null);
  });

  it('declares the vault card and both modes, and names where a person signs in', async () => {
    const chowdeck = adapter();
    assert.deepEqual(chowdeck.rails, ['card_vault']);
    assert.deepEqual(chowdeck.modes, ['handoff', 'browser']);
    assert.deepEqual(chowdeck.allowlist, ['chowdeck.com', 'www.chowdeck.com']);
    assert.match(chowdeck.loginHandoff().url, /\/store\/login$/);
    assert.match(chowdeck.loginHandoff().instructions, /Never send a password, PIN or one-time code/);
  });
});
