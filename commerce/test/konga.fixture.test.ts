import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { KongaAdapter, kongaItemFromUrl } from '../src/merchants/konga/adapter.ts';
import { kongaItemId, kongaProductPath, parseCard, parseProduct } from '../src/merchants/konga/parse.ts';
import { PlaywrightProvider } from '../src/browser/session.ts';
import { MemorySearchCache } from '../src/core/merchant.ts';

let server: Server;
let origin: string;
let directory: string;
let browser: Browser;
let provider: PlaywrightProvider;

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

function adapter(cache = new MemorySearchCache()) {
  return new KongaAdapter({ provider, origin, cache, cacheTtlSeconds: 900, readTimeoutMs: 2_000 });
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
    if (url.pathname.startsWith('/product/')) {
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
  browser = await chromium.launch({ headless: true });
  provider = new PlaywrightProvider({
    launch: async () => browser,
    auditDir: path.join(directory, 'audit'),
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

  it('refuses a browser quote and an impossible quantity instead of guessing', async () => {
    const konga = adapter();
    await assert.rejects(
      konga.quote(
        {
          itemId: 'konga:qasa-high-power-blender-and-grinder-2l-6665365',
          quantity: 1,
          mode: 'browser',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 7.5 } },
        },
        context,
      ),
      /completed on Konga/,
    );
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

  it('hands off with the product page and reads no status of its own', async () => {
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
    const ref = await konga.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#proposal=one', maxSpend: terms.total, userRefHash: 'u_hash' },
      context,
    );
    assert.match(ref.merchantOrderId, /^handoff_/);
    assert.equal(ref.url, `${origin}/product/qasa-high-power-blender-and-grinder-2l-6665365`);
    assert.equal(await konga.getStatus(ref, context), null);
  });

  it('declares no rail: the person pays Konga, not us', async () => {
    const konga = adapter();
    assert.deepEqual(konga.rails, []);
    assert.deepEqual(konga.modes, ['handoff']);
    assert.deepEqual(konga.allowlist, ['www.konga.com', 'konga.com']);
  });
});
