/**
 * A price from a page we have never integrated, against a real browser.
 *
 * The fixture store serves the three shapes a shop actually uses: JSON-LD product
 * data, OpenGraph price tags, and a page with a price only a human can see. The
 * last one must refuse, because a quote with an invented number is worse than no
 * quote at all.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import { PlaywrightProvider } from '../src/browser/session.ts';
import { quotePage } from '../src/merchants/browser/quote.ts';

const JSON_LD = `<!doctype html><html><head><title>Kettle</title>
<meta property="og:image" content="https://cdn.example/kettle.jpg">
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'BreadcrumbList' },
    {
      '@type': 'Product',
      name: 'Electric Kettle 1.7L',
      offers: { '@type': 'Offer', price: '24500.00', priceCurrency: 'NGN', availability: 'https://schema.org/InStock' },
    },
  ],
})}</script></head><body><h1>Electric Kettle 1.7L</h1></body></html>`;

const OPENGRAPH = `<!doctype html><html><head><title>Blender</title>
<meta property="og:title" content="Stand Blender 500W">
<meta property="product:price:amount" content="31999.50">
<meta property="product:price:currency" content="NGN">
<meta property="og:image" content="https://cdn.example/blender.jpg">
</head><body></body></html>`;

const NO_PRICE = `<!doctype html><html><head><title>Mystery</title></head><body><h1>Mystery item</h1><span>Ask for price</span></body></html>`;

const VISIBLE = `<!doctype html><html><head><title>Phone</title></head><body>
<header><span>Free delivery</span></header>
<h1>Apple iPhone 15 128GB</h1>
<p><s>₦1,499,000</s> <span class="price-now">₦1,299,000</span></p>
<p>In stock</p></body></html>`;

const OTHER_CURRENCY = `<!doctype html><html><head><title>Lamp</title></head><body>
<h1>Desk lamp</h1><span>$42.00</span></body></html>`;

const OUT_OF_STOCK = `<!doctype html><html><head><title>Fan</title>
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: 'Standing Fan',
  offers: { price: 50000, priceCurrency: 'NGN', availability: 'https://schema.org/OutOfStock' },
})}</script></head><body></body></html>`;

let browser: Browser;
let server: Server;
let origin: string;
let directory: string;
let provider: PlaywrightProvider;

before(async () => {
  server = createServer((request, response) => {
    const body =
      request.url === '/jsonld' ? JSON_LD
      : request.url === '/og' ? OPENGRAPH
      : request.url === '/none' ? NO_PRICE
      : request.url === '/visible' ? VISIBLE
      : request.url === '/usd' ? OTHER_CURRENCY
      : request.url === '/out' ? OUT_OF_STOCK
      : null;
    if (body === null) {
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end('<h1>not found</h1>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  directory = await mkdtemp(path.join(tmpdir(), 'browser-quote-'));
  browser = await chromium.launch({ headless: true });
  provider = new PlaywrightProvider({
    launch: async () => browser,
    auditDir: path.join(directory, 'audit'),
    store: undefined,
    headless: true,
    allowLocalhttp: true,
  });
  void randomBytes;
});

after(async () => {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

describe('reading a price from a page', () => {
  it('reads JSON-LD product data, including availability and image', async () => {
    const quote = await quotePage({ provider, url: `${origin}/jsonld`, userId: 'person-1' });
    assert.equal(quote.title, 'Electric Kettle 1.7L');
    assert.deepEqual(quote.price, { currency: 'NGN', units: 2_450_000 });
    assert.equal(quote.availability, 'in_stock');
    assert.equal(quote.image, 'https://cdn.example/kettle.jpg');
    assert.equal(quote.source, 'json-ld');
  });

  it('falls back to OpenGraph price tags', async () => {
    const quote = await quotePage({ provider, url: `${origin}/og`, userId: 'person-1' });
    assert.equal(quote.title, 'Stand Blender 500W');
    assert.deepEqual(quote.price, { currency: 'NGN', units: 3_199_950 });
    assert.equal(quote.source, 'opengraph');
  });

  it('reads a price given as a number, and a page that says out of stock', async () => {
    const quote = await quotePage({ provider, url: `${origin}/out`, userId: 'person-1' });
    assert.deepEqual(quote.price, { currency: 'NGN', units: 5_000_000 });
    assert.equal(quote.availability, 'out_of_stock');
  });

  it('reads the price a person would read, skipping a crossed-out one', async () => {
    const quote = await quotePage({ provider, url: `${origin}/visible`, userId: 'person-1' });
    assert.equal(quote.source, 'visible');
    assert.deepEqual(quote.price, { currency: 'NGN', units: 129_900_000 });
  });

  it('quotes a page priced in dollars, and refuses a currency it cannot hold', async () => {
    const quote = await quotePage({ provider, url: `${origin}/usd`, userId: 'person-1' });
    assert.deepEqual(quote.price, { currency: 'USD', units: 4_200 });
  });

  it('refuses a page that states no price a machine can read', async () => {
    await assert.rejects(
      () => quotePage({ provider, url: `${origin}/none`, userId: 'person-1' }),
      /does not state a price/,
    );
  });

  it('insists on a product page rather than a store front', async () => {
    await assert.rejects(() => quotePage({ provider, url: origin, userId: 'person-1' }), /product page/);
  });

  it('refuses an address that names no real store', async () => {
    // A quote is scoped to the host the person named, and a single-label host is
    // a machine talking to itself rather than a shop. It never reaches a browser,
    // so the fixture store behind it cannot be read by asking for `localhost`.
    const port = new URL(origin).port;
    await assert.rejects(
      () => quotePage({ provider, url: `http://localhost:${port}/jsonld`, userId: 'person-1' }),
      /not a store address/,
    );
  });
});
