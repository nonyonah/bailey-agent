/**
 * Asking a store whether it delivers, without buying anything.
 *
 * The fixture store is a checkout like the real thing: contact and address on one
 * screen, a continue control, then shipping methods and a payment choice. It
 * delivers to Lagos and refuses Enugu in its own words. Reading it must report
 * exactly that, and must never reach a payment or place an order.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchStealth } from '../src/browser/stealth.ts';
import { PlaywrightProvider } from '../src/browser/session.ts';
import { readDelivery } from '../src/merchants/browser/shipping.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';

const LAGOS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
});

const ENUGU = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '4 Ogui Road',
  city: 'Enugu',
  state: 'Enugu',
  postal_code: '400102',
  email: 'shopper@example.com',
});

const CART = `<!doctype html><html><body>
<div class="cart"><h1>Your cart</h1>
  <p>Indomie Instant Noodles Chicken 70 g x40 — ₦12,200.00</p>
  <button name="checkout" onclick="location.href='/checkouts/1'">Checkout</button></div>
</body></html>`;

const CHECKOUT = `<!doctype html><html><body>
<h1>Checkout</h1>
<form onsubmit="return false">
  <input type="email" autocomplete="email" placeholder="Your email">
  <input autocomplete="address-line1" name="address1" placeholder="Address">
  <input autocomplete="address-level2" name="city" placeholder="City">
  <select autocomplete="address-level1" name="state"><option>Lagos</option><option>Enugu</option></select>
  <input autocomplete="postal-code" name="zip" placeholder="Postal code">
  <input type="tel" autocomplete="tel" name="phone" placeholder="Phone">
  <button type="button" id="continue" onclick="showShipping()">Continue to shipping</button>
  <div id="shipping" style="display:none">
    <div id="shipping-options"></div>
    <div id="payment">
      <label><input type="radio" name="payment" value="transfer"> Bank Transfer</label>
      <label><input type="radio" name="payment" value="card"> Paystack card</label>
    </div>
    <p id="summary"></p>
  </div>
</form>
<script>
function showShipping() {
  const state = document.querySelector('[name=state]').value;
  const box = document.getElementById('shipping-options');
  const summary = document.getElementById('summary');
  document.getElementById('shipping').style.display = 'block';
  if (state === 'Enugu') {
    box.innerHTML = '<p>Shipping is not available for your address. We only deliver within Lagos.</p>';
    summary.textContent = '';
    return;
  }
  box.innerHTML = '<label for="standard"><input type="radio" id="standard" name="shipping" checked> Standard delivery 2-4 days — ₦4,499.00</label>'
    + '<label for="pickup"><input type="radio" id="pickup" name="shipping"> Pick up at the Lekki store — ₦0.00</label>';
  summary.textContent = 'Subtotal ₦12,200.00 Shipping ₦4,499.00 Total NGN ₦16,699.00';
}
</script>
</body></html>`;

let browser: Browser;
let shop: { origin: string; close(): Promise<void> };
let provider: PlaywrightProvider;
let directory: string;

before(async () => {
  browser = await launchStealth({ headless: true });
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-shipping-'));
  provider = new PlaywrightProvider({
    auditDir: path.join(directory, 'audit'),
    allowLocalhttp: true,
    launch: async () => browser,
  });
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/cart/add.js') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [{ id: 4_549_034_950_6857, quantity: 1 }] }));
      return;
    }
    if (url === '/cart') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CART);
      return;
    }
    if (url === '/products/indomie.js') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ variants: [{ id: 4_549_034_950_6857, available: true }] }));
      return;
    }
    if (url === '/products/indomie') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body><h1>Indomie Instant Noodles Chicken 70 g x40</h1><p>₦12,200.00</p></body></html>');
      return;
    }
    if (url === '/checkouts/1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CHECKOUT);
      return;
    }
    response.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  shop = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
});

after(async () => {
  await shop.close();
  await browser.close();
  await rm(directory, { recursive: true, force: true });
});

describe('asking a store what it charges to deliver', () => {
  it('reads the shipping methods and the total for an address it serves', async () => {
    const read = await readDelivery({
      provider,
      userId: 'developer-1',
      url: `${shop.origin}/products/indomie`,
      address: LAGOS,
    });

    assert.equal(read.reachable, true);
    assert.equal(read.city, 'Lekki');
    assert.equal(read.state, 'Lagos');
    assert.equal(read.reason, null);
    const labels = read.methods.map((method) => method.label).join(' | ');
    assert.match(labels, /Standard delivery 2-4 days/);
    assert.match(labels, /Pick up/);
    const standard = read.methods.find((method) => /Standard/.test(method.label));
    assert.deepEqual(standard?.amount, parseMoney('4499.00', 'NGN'));
    const pickup = read.methods.find((method) => /Pick up/.test(method.label));
    assert.deepEqual(pickup?.amount, { currency: 'NGN', units: 0 }, 'free is a price of zero, not an absence');
    assert.deepEqual(read.shipping, parseMoney('4499.00', 'NGN'), 'shipping is read from the store\'s own cost summary');
    assert.deepEqual(read.total, parseMoney('16699.00', 'NGN'), 'the total is not the subtotal');
    assert.equal(read.currency, 'NGN');
    assert.ok(read.steps.includes('address_filled'), 'the address was filled and then submitted');
  });

  it('answers an address it does not serve in the store\'s own words', async () => {
    const read = await readDelivery({
      provider,
      userId: 'developer-1',
      url: `${shop.origin}/products/indomie`,
      address: ENUGU,
    });

    assert.equal(read.reachable, false);
    assert.deepEqual(read.methods, []);
    assert.equal(read.total, null);
    assert.equal(read.shipping, null);
    assert.match(String(read.reason), /Shipping is not available for your address/);
    assert.match(String(read.reason), /only deliver within Lagos/);
    assert.equal(read.city, 'Enugu');
  });

  it('fills the cart from the page it was given, so nothing has to be set up first', async () => {
    const read = await readDelivery({
      provider,
      userId: 'developer-2',
      url: `${shop.origin}/products/indomie`,
      address: LAGOS,
      quantity: 1,
    });
    assert.ok(read.steps.includes('cart_filled'));
    assert.ok(read.steps.includes('checkout_opened'));
  });
});
