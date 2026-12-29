/**
 * A person-paid transfer, end to end through the API.
 *
 * The order is created and approved before any storefront is touched, then one
 * call drives the store's own checkout, reads the account it states, places the
 * order so it has a number, and answers with that number. Placing an order pays
 * nothing: the person sends the money from their own bank, and the store's pay
 * control is never pressed.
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
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';
import { sign } from '../src/api/webhooks.ts';

const ADDRESS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
});

const CART = `<!doctype html><html><body>
<div class="modal" role="dialog"><h2>DISCOUNT</h2><button aria-label="Close" onclick="this.closest('.modal').remove()">×</button></div>
<div class="cart"><h1>Your cart</h1>
  <p>Indomie Instant Noodles Chicken 70 g x40 — ₦12,200.00</p>
  <button name="checkout" onclick="location.href='/checkouts/1'">Checkout</button></div>
<style>.modal { position: fixed; inset: 0; background: rgba(0,0,0,.4); display: flex; align-items: center;
  justify-content: center; z-index: 90; }</style>
</body></html>`;

const CHECKOUT = `<!doctype html><html><body>
<h1>Checkout</h1>
<form>
  <input type="email" autocomplete="email" placeholder="Your email">
  <input autocomplete="given-name" name="first-name" placeholder="First name">
  <input autocomplete="family-name" name="last-name" placeholder="Last name">
  <input autocomplete="address-line1" name="address1" placeholder="Address">
  <input autocomplete="address-level2" name="city" placeholder="City">
  <select autocomplete="address-level1" name="state"><option>Lagos</option><option>Abuja</option></select>
  <input autocomplete="postal-code" name="zip" placeholder="Postal code">
  <input type="tel" autocomplete="tel" name="phone" placeholder="Phone">
  <button type="button" id="continue" onclick="document.getElementById('pay-step').style.display='block'">Continue to payment</button>
  <div id="pay-step" style="display:none">
    <label><input type="radio" name="payment" value="paystack" id="opt-card"> Paystack</label>
    <label><input type="radio" name="payment" value="transfer" id="opt-transfer" onchange="document.getElementById('pay').textContent='Complete order ₦16,699.00'; document.getElementById('instruction').style.display='block'"> Bank Transfer</label>
    <div id="instruction" style="display:none">
      Use the Instant Transfer option to pay the total amount due to:
      Account Name: S.E.S.LTD - WALLET CREDITS
      Account Number: 0153912558
      Bank: GTB
    </div>
    <input autocomplete="cc-number" name="cardnumber" placeholder="Card number">
    <input autocomplete="cc-exp" name="expiry" placeholder="MM/YY">
    <input autocomplete="cc-csc" name="cvc" placeholder="CVC">
    <button type="button" name="pay" id="pay" onclick="document.getElementById('pay').textContent.startsWith('Complete order') ? fetch('/placed', {method:'POST'}).then(() => { location.href = '/thank-you'; }) : fetch('/paid')">Pay now ₦16,699.00</button>
  </div>
</form>
</body></html>`;

let browser: Browser;
let store: { origin: string; close(): Promise<void> };
let paidRequests = 0;
let placedRequests = 0;
/** What the store's own order page says, which changes as the order progresses. */
let statusPage = 'processing';
let api: { base: string; key: string; close(): Promise<void> };
let apiStore: Store;

async function shop(): Promise<{ origin: string; close(): Promise<void> }> {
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
    if (url === '/checkouts/1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CHECKOUT);
      return;
    }
    if (url === '/paid') {
      paidRequests += 1;
      response.writeHead(200).end('{}');
      return;
    }
    if (url === '/placed') {
      placedRequests += 1;
      response.writeHead(200).end('{}');
      return;
    }
    if (url === '/thank-you') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body><h1>Thank you</h1><p>Your order number is #1008. Pay it from your own bank with that reference.</p>'
        + '<a href="/orders/token123">View your order</a></body></html>');
      return;
    }
    if (url === '/orders/token123') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const pages: Record<string, string> = {
        shipped: '<!doctype html><html><body><h1>Order #1008</h1><p>Paid. Fulfilled.</p><p>Tracking number: GIG123456789</p><p>GIG logistics</p></body></html>',
        paid: '<!doctype html><html><body><h1>Order #1008</h1><p>Paid. Payment received in full.</p></body></html>',
        quiet: '<!doctype html><html><body><h1>Order #1008</h1><p>Waiting to hear from the store.</p></body></html>',
      };
      response.end(pages[statusPage] ?? pages.quiet!);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CART);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const naira = (value: string) => parseMoney(value, 'NGN');

before(async () => {
  browser = await launchStealth({ headless: true });
  store = await shop();
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-transfer-'));
  apiStore = new Store(path.join(directory, 'transfer.db'));
  const developer = await apiStore.registerDeveloper({ name: 'transfer', testMode: true });
  const provider = new PlaywrightProvider({
    auditDir: path.join(directory, 'audit'),
    allowLocalhttp: true,
    launch: async () => browser,
  });
  const server = createApiServer({
    store: apiStore,
    registry: new AdapterRegistry(),
    provider,
    userSalt: 'transfer-salt-0123456789abcdef0123',
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({ perOrder: naira('50000.00'), daily: naira('200000.00'), weekly: naira('1000000.00'), monthly: naira('2000000.00') }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await apiStore.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
  await store.close();
  await browser.close();
});

const createOrder = (body: Record<string, unknown>) =>
  fetch(`${api.base}/v1/stores/checkout`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `${store.origin}/products/indomie`, variant_id: '45490349506857',
      price: { amount: '12200.00', currency: 'NGN' },
      // The page states the item price; shipping appears at the checkout, so the
      // approval is a ceiling above it.
      max_spend: { amount: '20000.00', currency: 'NGN' },
      address: ADDRESS, user_ref: 'buyer-1', ...body,
    }),
  });

const placeTransfer = (id: string, body: Record<string, unknown> = { address: ADDRESS, user_ref: 'buyer-1' }) =>
  fetch(`${api.base}/v1/orders/${id}/place-transfer`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('a transfer order the person pays themselves', () => {
  let orderId: string;

  it('creates an order with a ceiling and no approval page of ours, before touching the store', async () => {
    const answered = await createOrder({});
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 201, JSON.stringify(body));
    orderId = String(body.order_id);
    assert.match(orderId, /^ord_/);
    assert.equal(body.total?.currency ?? body.total_currency ?? 'NGN', 'NGN');
    assert.equal(body.approval_url, undefined, 'no approval page of ours is opened for a transfer order');
    // Nothing at the store has been touched yet.
    assert.equal(placedRequests, 0);
    assert.equal(paidRequests, 0);
  });

  it('places the order and hands back the account and its number', async () => {
    const answered = await placeTransfer(orderId);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.status, 'awaiting_payment');
    assert.equal(body.merchant_order_ref, '#1008');
    assert.equal(body.confirmed, true);
    assert.equal(body.instruction.kind, 'transfer');
    assert.equal(body.instruction.accountNumber, '0153912558');
    assert.equal(body.instruction.bank, 'GTB');
    assert.match(String(body.instruction.accountName), /WALLET CREDITS/);
    assert.deepEqual(body.instruction.amount, { units: 1_669_900, currency: 'NGN' });
    // The store placed the order; nothing was paid.
    assert.equal(placedRequests, 1);
    assert.equal(paidRequests, 0);
  });

  it('answers the same order number instead of placing a second order', async () => {
    const answered = await placeTransfer(orderId);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200);
    assert.equal(body.already, true);
    assert.equal(body.merchant_order_ref, '#1008');
    assert.equal(placedRequests, 1, 'the store was asked once, not twice');
  });

  it('requires proof of ownership before placing the transfer', async () => {
    const created = await createOrder({});
    const fresh = (await created.json()) as Record<string, any>;
    const id = String(fresh.order_id);
    const before = placedRequests;
    // No user_ref: a key shared by many people is not proof of whose order it is.
    const anonymous = await fetch(`${api.base}/v1/orders/${id}/place-transfer`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify({ address: ADDRESS }),
    });
    assert.equal(anonymous.status, 400, await anonymous.clone().text());
    const anonymousBody = (await anonymous.json()) as Record<string, any>;
    assert.equal(anonymousBody.error, 'invalid_input');
    assert.match(String(anonymousBody.message), /user_ref is required/);
    // Another person's user_ref is not this order.
    const someoneElse = await placeTransfer(id, { address: ADDRESS, user_ref: 'buyer-2' });
    assert.equal(someoneElse.status, 404, await someoneElse.clone().text());
    assert.equal(((await someoneElse.json()) as Record<string, any>).error, 'not_found');
    assert.equal(placedRequests, before, 'nothing was placed without the owner');
  });

  it('refuses a checkout that grew past the approved ceiling', async () => {
    const created = await createOrder({
      price: { amount: '12200.00', currency: 'NGN' },
      max_spend: { amount: '13000.00', currency: 'NGN' },
    });
    const body = (await created.json()) as Record<string, any>;
    const refused = await placeTransfer(String(body.order_id));
    const answered = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 402, JSON.stringify(answered));
    assert.equal(answered.error, 'spend_cap');
    assert.match(String(answered.message), /above the 13000\.00 the person approved/);
    assert.equal(placedRequests, 1, 'nothing more was placed');
  });
});

describe("reading a store's own order page", () => {
  const observe = (id: string) => {
    const observedAt = Date.now();
    const assertion = JSON.stringify({ order_id: id, scope: 'observe', observed_at: observedAt });
    return fetch(`${api.base}/v1/orders/${id}/observe`, {
      method: 'POST',
      headers: {
        'x-api-key': api.key,
        'content-type': 'application/json',
        'x-worker-signature': sign('a'.repeat(40), assertion, observedAt),
      },
      body: JSON.stringify({ observed_at: observedAt }),
    });
  };

  let orderId: string;

  it('keeps the link the confirmation offered when the order was placed', async () => {
    const created = (await (await createOrder({})).json()) as Record<string, any>;
    orderId = String(created.order_id);
    const placed = (await (await placeTransfer(orderId)).json()) as Record<string, any>;
    assert.equal(placed.status, 'awaiting_payment');
    assert.match(String(placed.status_url), /\/orders\/token123$/);

    const read = (await (await fetch(`${api.base}/v1/orders/${orderId}`, { headers: { 'x-api-key': api.key } })).json()) as Record<string, any>;
    assert.equal(read.merchant_order_ref, '#1008');
    assert.match(String(read.status_url), /\/orders\/token123$/);
    assert.equal(read.status, 'awaiting_user');
  });

  it('leaves the order alone while the store says nothing has happened', async () => {
    const answered = await observe(orderId);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.deepEqual(body.advanced, []);
    assert.equal(body.status, 'awaiting_user');
    assert.equal(body.observed.paid, false);
  });

  it('advances to shipped, with tracking, when the store says it went', async () => {
    statusPage = 'shipped';
    const answered = await observe(orderId);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.deepEqual(body.advanced, ['paid', 'placed', 'shipped']);
    assert.equal(body.status, 'shipped');
    assert.equal(body.observed.tracking, 'GIG123456789');
    assert.equal(body.observed.carrier, 'GIG');
    // The store's own words are kept, so the claim can be checked.
    assert.match(String(body.observed.evidence), /Fulfilled/);
  });

  it('answers a developer who has only their API key', async () => {
    const created = (await (await createOrder({})).json()) as Record<string, any>;
    const id = String(created.order_id);
    await placeTransfer(id);
    statusPage = 'paid';

    const answered = await fetch(`${api.base}/v1/orders/${id}/observe`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: '{}',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    // The order was already placed at the store, so the page saying paid confirms
    // both the payment and the placement the store numbered.
    assert.deepEqual(body.advanced, ['paid', 'placed']);
    assert.equal(body.status, 'placed');
  });

  it('still refuses a worker signature that does not verify', async () => {
    const created = (await (await createOrder({})).json()) as Record<string, any>;
    const id = String(created.order_id);
    await placeTransfer(id);

    const answered = await fetch(`${api.base}/v1/orders/${id}/observe`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json', 'x-worker-signature': 'not-a-signature' },
      body: '{}',
    });
    assert.equal(answered.status, 401);
  });

  it('stamps the look, so the schedule does not read the page again for free', async () => {
    const created = (await (await createOrder({})).json()) as Record<string, any>;
    const id = String(created.order_id);
    await placeTransfer(id);
    statusPage = 'quiet';

    const answered = await observe(id);
    assert.equal(answered.status, 200);
    const due = await apiStore.ordersToObserve({ now: Date.now() });
    assert.equal(due.some((entry: { orderId: string }) => entry.orderId === id), false);
  });

  it('is idempotent: a second read of a shipped order advances nothing', async () => {
    const answered = await observe(orderId);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200);
    assert.deepEqual(body.advanced, []);
    assert.equal(body.status, 'shipped');
  });
});
