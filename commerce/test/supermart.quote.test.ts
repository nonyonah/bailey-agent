/**
 * A searched Supermart item, quoted and then ordered.
 *
 * The id a search answers with and the id a quote takes are the same id — that is
 * the whole point of this file. Before it, `supermart:<handle>` reached a quote
 * route that only knew adapters, and answered "unknown item id" for an id the
 * search had just produced.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchStealth } from '../src/browser/stealth.ts';
import { PlaywrightProvider } from '../src/browser/session.ts';
import { supermartQuote } from '../src/merchants/supermart/quote.ts';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { parseMoney } from '../src/core/money.ts';
import type { QuoteTerms } from '../src/core/merchant.ts';
import type { Browser } from 'playwright';

const ADDRESS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
});

const IN_STOCK = `<!doctype html><html><head><title>Indomie Instant Noodles Chicken 70 g x40</title>
<meta property="og:image" content="https://cdn.supermart.ng/indomie.jpg">
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: 'Indomie Instant Noodles Chicken 70 g x40',
  offers: { '@type': 'Offer', price: '12200.00', priceCurrency: 'NGN', availability: 'https://schema.org/InStock' },
})}</script></head><body><h1>Indomie Instant Noodles Chicken 70 g x40</h1></body></html>`;

const OUT_OF_STOCK = `<!doctype html><html><head><title>Soyer Apartment Heater</title>
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: 'Soyer Apartment Heater',
  offers: { '@type': 'Offer', price: '180000.00', priceCurrency: 'NGN', availability: 'https://schema.org/OutOfStock' },
})}</script></head><body></body></html>`;

let browser: Browser;
let shop: { origin: string; close(): Promise<void> };
let provider: PlaywrightProvider;
let directory: string;

before(async () => {
  browser = await launchStealth({ headless: true });
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-supermart-quote-'));
  provider = new PlaywrightProvider({
    auditDir: path.join(directory, 'audit'),
    allowLocalhttp: true,
    launch: async () => browser,
  });
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/products/indomie') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(IN_STOCK);
      return;
    }
    if (url === '/products/heater') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(OUT_OF_STOCK);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html><body>Not found</body></html>');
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

describe('quoting a Supermart item from its own page', () => {
  it('takes the handle from the id the search gave and reads the page\'s price', async () => {
    const terms = await supermartQuote({
      provider,
      userId: 'developer-1',
      itemId: 'supermart:indomie',
      quantity: 2,
      delivery: { type: 'address', address: ADDRESS },
      origin: shop.origin,
      now: 1_800_000_000_000,
    });

    assert.equal(terms.merchant, 'supermart');
    assert.equal(terms.itemId, 'supermart:indomie', 'the id the caller searched with is the id quoted back');
    assert.equal(terms.title, 'Indomie Instant Noodles Chicken 70 g x40');
    assert.equal(terms.quantity, 2);
    assert.deepEqual(terms.unitPrice, parseMoney('12200.00', 'NGN'));
    assert.deepEqual(terms.subtotal, parseMoney('24400.00', 'NGN'));
    assert.deepEqual(terms.total, parseMoney('24400.00', 'NGN'));
    assert.equal(terms.totalIsFinal, false, 'shipping is decided at the store checkout, so the person approves a ceiling');
    assert.equal(terms.mode, 'browser', 'Supermart is driven through its own checkout');
    assert.equal(terms.paymentMethod, 'vaulted_card');
    assert.equal(terms.delivery.summary, 'Lekki, Lagos');
    assert.equal(terms.createdAt, 1_800_000_000_000);
    assert.equal(terms.expiresAt, 1_800_000_000_000 + 15 * 60 * 1000);
  });

  it('refuses an item the store says is out of stock instead of quoting it', async () => {
    await assert.rejects(
      () => supermartQuote({
        provider,
        userId: 'developer-1',
        itemId: 'supermart:heater',
        delivery: { type: 'address', address: ADDRESS },
        origin: shop.origin,
      }),
      (error: unknown) => {
        assert.match(String((error as Error).message), /out of stock/i);
        return true;
      },
    );
  });

  it('says an id carries no handle, and that there is no browser to read with', async () => {
    await assert.rejects(
      () => supermartQuote({
        provider,
        userId: 'developer-1',
        itemId: 'supermart:',
        delivery: { type: 'address', address: ADDRESS },
        origin: shop.origin,
      }),
      /carries its product handle/i,
    );
    await assert.rejects(
      () => supermartQuote({
        provider: null,
        userId: 'developer-1',
        itemId: 'supermart:indomie',
        delivery: { type: 'address', address: ADDRESS },
        origin: shop.origin,
      }),
      /no browser/i,
    );
  });
});

describe('the quote route taking the id a search returned', () => {
  let api: { base: string; key: string; close(): Promise<void> };
  let store: Store;
  let developerId: string;
  const calls: Array<Record<string, unknown>> = [];

  before(async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'bailey-supermart-api-'));
    store = new Store(path.join(tmp, 'supermart.db'));
    const developer = await store.registerDeveloper({ name: 'supermart-quote', testMode: true });
    developerId = developer.id;
    const terms = (asked: Record<string, unknown>): QuoteTerms => {
      const quantity = Number(asked.quantity ?? 1);
      const unitPrice = parseMoney('12200.00', 'NGN');
      const now = Number(asked.now ?? Date.now());
      return {
        merchant: 'supermart',
        itemId: String(asked.itemId),
        title: 'Indomie Instant Noodles Chicken 70 g x40',
        quantity,
        unitPrice,
        subtotal: { currency: 'NGN', units: unitPrice.units * quantity },
        fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
        total: { currency: 'NGN', units: unitPrice.units * quantity },
        totalIsFinal: false,
        paymentMethod: 'vaulted_card',
        mode: 'browser',
        delivery: { summary: 'Lekki, Lagos', targetHash: 'h'.repeat(32) },
        createdAt: now,
        expiresAt: now + 15 * 60 * 1000,
      };
    };
    const server = createApiServer({
      store,
      registry: new AdapterRegistry(),
      userSalt: 'supermart-salt-0123456789abcdef0',
      approvalSecret: 'q'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => ({
        perOrder: parseMoney('50000.00', 'NGN'),
        daily: parseMoney('200000.00', 'NGN'),
        weekly: parseMoney('1000000.00', 'NGN'),
        monthly: parseMoney('2000000.00', 'NGN'),
      }),
      supermartQuote: async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return terms(input as unknown as Record<string, unknown>);
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    api = {
      base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      key: developer.apiKey,
      async close() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await store.close();
        await rm(tmp, { recursive: true, force: true });
      },
    };
  });

  after(async () => {
    await api.close();
  });

  const post = (pathname: string, body: Record<string, unknown>) =>
    fetch(`${api.base}${pathname}`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('quotes the id the search returned instead of calling it unknown', async () => {
    const answered = await post('/v1/quote', {
      item_id: 'supermart:indomie',
      quantity: 2,
      delivery: { type: 'address', address: ADDRESS },
      user_ref: 'shopper-1',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.match(String(body.quote_id), /^qte_/);
    assert.equal(body.merchant, 'supermart');
    assert.equal(body.mode, 'browser');
    assert.equal(body.total_is_final, false);
    assert.equal(body.payment_method, 'vaulted_card');
    assert.deepEqual(body.total, { amount: '24400.00', currency: 'NGN' });

    assert.equal(calls.length, 1);
    const asked = calls[0] as Record<string, any>;
    assert.equal(asked.itemId, 'supermart:indomie');
    assert.equal(asked.quantity, 2);
    assert.equal(asked.city, 'Lekki', 'the page is read as someone in the delivery city');
  });

  it('turns that quote into an order with a ceiling, which is what the person approves', async () => {
    const quoted = await post('/v1/quote', {
      item_id: 'supermart:indomie',
      delivery: { type: 'address', address: ADDRESS },
      user_ref: 'shopper-1',
    });
    const quote = (await quoted.json()) as Record<string, any>;
    const ordered = await post('/v1/orders', {
      quote_id: quote.quote_id,
      max_spend: { amount: '20000.00', currency: 'NGN' },
      user_ref: 'shopper-1',
      mode: 'browser',
      idempotency_key: 'supermart-quote-1',
    });
    const order = (await ordered.json()) as Record<string, any>;
    assert.equal(ordered.status, 201, JSON.stringify(order));
    assert.match(String(order.order_id), /^ord_/);
    assert.equal(order.approved, false, 'nothing is ordered before the person approves');
    assert.match(String(order.approval_url), /\/approve\?order=/, 'the person approves the order with their passkey before the card is charged');
    assert.match(String(order.next_step), /pay-vault/);
    const stored = await store.order(developerId, String(order.order_id));
    assert.equal(stored.merchant, 'supermart');
    assert.equal(stored.checkoutUrl, null, 'the store is not touched at the quote');
  });

  it('still refuses an id from a merchant that does not exist', async () => {
    const answered = await post('/v1/quote', {
      item_id: 'nowhere:indomie',
      delivery: { type: 'address', address: ADDRESS },
      user_ref: 'shopper-1',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 404, JSON.stringify(body));
    assert.equal(body.error, 'not_found');
    assert.equal(calls.length, 2, 'the Supermart rail was not asked about someone else\'s id');
  });
});
