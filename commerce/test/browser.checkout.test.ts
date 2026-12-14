/**
 * Walking a store's own checkout up to the card form, and stopping there.
 *
 * The fixture is a storefront shaped like a Nigerian theme, overlay and all: a
 * welcome modal sits over the cart, the checkout button is behind it, the
 * checkout asks for contact then address, and the card form is behind a
 * "Continue to payment" button next to a Pay button that must never be pressed.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { launchStealth } from '../src/browser/stealth.ts';
import { injectAddress, ADDRESS_SELECTORS } from '../src/browser/address.ts';
import { choosePayment, completeTransferOrder, paymentOptions, reachCardForm } from '../src/merchants/browser/checkout.ts';
import { CommerceError } from '../src/core/errors.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { Run } from '../src/browser/session.ts';

const parseNaira = (value: string) => parseMoney(value, 'NGN');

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
<div class="modal" role="dialog">
  <h2>DISCOUNT</h2>
  <p>Use the code FIRSTORDER when you checkout.</p>
  <button aria-label="Close" onclick="this.closest('.modal').remove()">×</button>
</div>
<div class="cart">
  <h1>Your cart</h1>
  <p>Indomie Instant Noodles Chicken 70 g x40 — ₦12,200.00</p>
  <button name="checkout" onclick="location.href='/checkouts/1'">Checkout</button>
</div>
<style>
  .modal { position: fixed; inset: 0; background: rgba(0,0,0,.4); display: flex; flex-direction: column;
           align-items: center; justify-content: center; z-index: 90; }
</style>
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
let strict: { origin: string; close(): Promise<void> };
let paidRequests = 0;
let placedRequests = 0;
let context: BrowserContext;
let page: Page;

async function shop(options: { cart: boolean }): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/cart/add.js') {
      if (!options.cart) {
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
        return;
      }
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
      response.end('<!doctype html><html><body><h1>Thank you</h1><p>Your order number is #1008. Pay it from your own bank with that reference.</p></body></html>');
      return;
    }
    response.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The page, plus the two Run methods these modules use. */
function runOf(target: Page, audits: { action: string; fields: unknown }[]): Run {
  return {
    page: target,
    open: async (url: string) => {
      await target.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    },
    audit: async (action: string, fields: unknown) => {
      audits.push({ action, fields });
      return undefined;
    },
  } as unknown as Run;
}

before(async () => {
  browser = await launchStealth({ headless: true });
  store = await shop({ cart: true });
  strict = await shop({ cart: false });
  context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  page = await context.newPage();
});

after(async () => {
  await context.close();
  await browser.close();
  await store.close();
  await strict.close();
});

describe('driving a storefront to its card form', () => {
  it('fills the cart, gets past the overlay, fills the address and stops at the card fields', async () => {
    await page.goto(`${store.origin}/`, { waitUntil: 'domcontentloaded' });
    const audits: { action: string; fields: unknown }[] = [];
    const reached = await reachCardForm(runOf(page, audits), {
      origin: store.origin,
      variantId: '45490349506857',
      address: ADDRESS,
    });

    assert.equal(reached.ready, 'card_form', JSON.stringify(reached));
    if (reached.ready !== 'card_form') return;
    assert.deepEqual([...reached.cardFields].sort(), ['cvc', 'number']);
    assert.ok(reached.steps.includes('cart_filled'));
    assert.ok(reached.steps.includes('address_filled'));
    assert.ok(reached.steps.includes('card_form'));
    assert.match(reached.url, /\/checkouts\/1$/);

    // The address really landed in the page, not just in the report.
    assert.equal(await page.locator('input[name="address1"]').inputValue(), '12 Admiralty Way');
    assert.equal(await page.locator('input[name="city"]').inputValue(), 'Lekki');
    assert.equal(await page.locator('input[name="zip"]').inputValue(), '106104');
    assert.equal(await page.locator('select[name="state"]').inputValue(), 'Lagos');

    // And nothing paid for anything.
    assert.equal(paidRequests, 0);
    assert.ok(audits.some((entry) => entry.action === 'card_form_reached'));
  });

  it('refuses a store that does not take the item into its cart', async () => {
    await page.goto(`${strict.origin}/`, { waitUntil: 'domcontentloaded' });
    await assert.rejects(
      () => reachCardForm(runOf(page, []), { origin: strict.origin, variantId: '1', address: ADDRESS }),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
  });
});

describe('filling an address into a checkout', () => {
  it('reports the fields it filled and the ones the checkout did not have', async () => {
    await page.goto(`${store.origin}/checkouts/1`, { waitUntil: 'domcontentloaded' });
    const report = await injectAddress(runOf(page, []), ADDRESS);
    assert.ok(report.filled.includes('street'));
    assert.ok(report.filled.includes('city'));
    assert.ok(report.filled.includes('region'));
    assert.ok(report.filled.includes('postal'));
    // This checkout has no separate second line or country select.
    assert.ok(report.skipped.includes('extended') || report.skipped.includes('country'));
    assert.equal(await page.locator('input[name="address1"]').inputValue(), '12 Admiralty Way');
    assert.equal(await page.locator('select[name="state"]').inputValue(), 'Lagos');
  });

  it('refuses a page with no address fields rather than claiming it filled one', async () => {
    await page.setContent('<html><body><h1>Nothing to fill</h1></body></html>');
    await assert.rejects(
      () => injectAddress(runOf(page, []), ADDRESS, { selectors: ADDRESS_SELECTORS }),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
  });
});

describe('choosing how a checkout is paid', () => {
  it('reads the transfer account the store states, without pressing anything', async () => {
    await page.goto(`${store.origin}/checkouts/1`, { waitUntil: 'domcontentloaded' });
    await page.locator('#continue').click();
    const paidBefore = paidRequests;
    const instruction = await choosePayment(runOf(page, []), { amount: parseNaira('16699.00') });
    assert.equal(instruction.kind, 'transfer');
    if (instruction.kind !== 'transfer') return;
    assert.equal(instruction.method, 'Bank Transfer');
    assert.equal(instruction.accountNumber, '0153912558');
    assert.equal(instruction.bank, 'GTB');
    assert.match(instruction.accountName, /WALLET CREDITS/);
    // The amount is the store's own, read from the control that would spend it.
    assert.deepEqual(instruction.amount, { units: 1_669_900, currency: 'NGN' });
    assert.equal(paidRequests, paidBefore);
  });

  it('answers a card choice with what it needs instead of pressing pay', async () => {
    await page.goto(`${store.origin}/checkouts/1`, { waitUntil: 'domcontentloaded' });
    await page.locator('#continue').click();
    const paidBefore = paidRequests;
    const instruction = await choosePayment(runOf(page, []), { amount: parseNaira('16699.00'), prefer: 'card' });
    assert.equal(instruction.kind, 'card');
    if (instruction.kind !== 'card') return;
    assert.equal(instruction.needs, 'approval');
    assert.match(instruction.method, /paystack/i);
    assert.equal(paidRequests, paidBefore);
  });

  it('states every option the store offers, in its order', async () => {
    await page.goto(`${store.origin}/checkouts/1`, { waitUntil: 'domcontentloaded' });
    await page.locator('#continue').click();
    const options = await paymentOptions(runOf(page, []));
    assert.deepEqual(options.map((option) => option.kind), ['card', 'transfer']);
  });

  it('refuses a checkout that offers nothing it can read', async () => {
    await page.setContent('<html><body><h1>No payment here</h1></body></html>');
    await assert.rejects(
      () => choosePayment(runOf(page, []), { amount: parseNaira('16699.00') }),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
  });
});

describe('placing the transfer order for a person to pay', () => {
  it('presses the store\'s own order control and reads the number it confirms', async () => {
    await page.goto(`${store.origin}/checkouts/1`, { waitUntil: 'domcontentloaded' });
    await page.locator('#continue').click();
    const instruction = await choosePayment(runOf(page, []), { amount: parseNaira('16699.00') });
    assert.equal(instruction.kind, 'transfer');

    const audits: { action: string; fields: unknown }[] = [];
    const before = placedRequests;
    const placed = await completeTransferOrder(runOf(page, audits));
    assert.equal(placedRequests, before + 1, 'the store was asked to place exactly one order');
    assert.equal(placed.confirmed, true);
    assert.equal(placed.orderNumber, '#1008');
    assert.match(placed.url, /thank-you/);
    // Placing the order is not paying it.
    assert.equal(paidRequests, 0);
    assert.ok(audits.some((entry) => entry.action === 'transfer_order_placed'));
  });

  it('refuses a checkout whose only control pays, rather than pressing it', async () => {
    await page.setContent('<html><body><h1>Checkout</h1><button>Pay now ₦16,699.00</button></body></html>');
    await assert.rejects(
      () => completeTransferOrder(runOf(page, [])),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
    assert.equal(paidRequests, 0);
  });
});
