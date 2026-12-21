/**
 * opencommerce over a fake Agentcard, in the shapes its docs state.
 *
 * What is being checked is the seam: a search is the shopper's words, a quote is
 * the cart Agentcard built with the store's own total, and a confirmation is the
 * same call with `confirm: true` — never sent before the person approved.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { OpencommerceClient } from '../src/merchants/opencommerce/client.ts';
import { OpencommerceAdapter, opencommerceItemId, parseOpencommerceItemId } from '../src/merchants/opencommerce/adapter.ts';

let server: Server;
let base: string;
/** Every /buy body, so what was asked can be asserted. */
let asked: Array<Record<string, unknown>> = [];
/** What the next /buy answers. */
let answer: Record<string, unknown> = {};

const context = { userId: 'shopper-1', city: 'Austin', device: 'desktop' as const };

const PRODUCTS = [
  {
    product_id: 'p_0a02f4ebb745',
    name: 'Amazon Basics 20-Pack AA Alkaline Batteries',
    store: 'Amazon',
    price: { amount_cents: 999, currency: 'USD' },
    price_text: '$9.99',
    url: 'https://www.amazon.com/dp/B00NTCH52W',
    image_url: 'https://files.example/batteries.png',
  },
  {
    product_id: 'p_flight_1',
    name: 'Lagos to London, 12 Jan, one way',
    store: 'Airline',
    price: { amount_cents: 78000, currency: 'USD' },
    price_text: '$780.00',
  },
];

const CART = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  currency: 'USD',
  items: [
    { name: 'Amazon Basics 20-Pack AA Alkaline Batteries', qty: 2, priceCents: 999, lineTotalCents: 1998, ref: 'p_0a02f4ebb745' },
  ],
  subtotalCents: 1998,
  serviceFeesCents: 50,
  total: { amount_cents: 2048, currency: 'USD' },
  total_status: 'estimate',
  total_is_estimate: true,
};

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (url.pathname === '/api/v2/oauth/token') {
        return send(200, { access_token: 'tok_1', expires_in: 3600 });
      }
      if (url.pathname === '/buy') {
        asked.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        return send(200, answer);
      }
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Agentcard did not start');
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter() {
  return new OpencommerceAdapter({
    client: new OpencommerceClient({ clientId: 'id', clientSecret: 'secret', baseUrl: base }),
  });
}

describe('opencommerce item ids', async () => {
  it('carry the product and, when there is one, the store', () => {
    assert.equal(opencommerceItemId('p_1', 'Amazon'), 'opencommerce:p_1@Amazon');
    assert.equal(opencommerceItemId('p_1'), 'opencommerce:p_1');
    assert.deepEqual(parseOpencommerceItemId('opencommerce:p_1@Amazon'), { productId: 'p_1', storeId: 'Amazon' });
    assert.deepEqual(parseOpencommerceItemId('opencommerce:p_1'), { productId: 'p_1' });
    assert.throws(() => parseOpencommerceItemId('chowdeck:1:2'), /starts with opencommerce:/);
  });
});

describe('opencommerce as a merchant', async () => {
  it('searches with the shopper own words and prices what came back', async () => {
    asked = [];
    answer = { status: 'needs_input', reply: 'Here are two.', products: PRODUCTS, carts: [], links: [] };
    const found = await adapter().search({ query: 'two packs of AA batteries', limit: 5 }, context);
    assert.equal(asked[0]?.ask, 'two packs of AA batteries');
    assert.equal(asked[0]?.external_user_id, 'shopper-1');
    assert.equal(found.items.length, 2);
    assert.equal(found.items[0]?.id, 'opencommerce:p_0a02f4ebb745@Amazon');
    assert.deepEqual(found.items[0]?.price, { currency: 'USD', units: 999 });
    // A flight is a product like any other, and carries no page.
    assert.equal(found.items[1]?.url, '');
  });

  it('quotes the cart the store built, with its own total and fees', async () => {
    asked = [];
    answer = { status: 'needs_input', reply: 'Added.', products: PRODUCTS, carts: [CART], links: [] };
    const terms = await adapter().quote(
      {
        itemId: 'opencommerce:p_0a02f4ebb745@Amazon',
        quantity: 2,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX' } },
      },
      context,
    );
    // Picking the product is what fills the cart; nothing is confirmed.
    assert.equal(asked[0]?.product_id, 'p_0a02f4ebb745');
    assert.equal(asked[0]?.confirm, undefined);
    assert.deepEqual(terms.subtotal, { currency: 'USD', units: 1998 });
    assert.deepEqual(terms.fees.service, { currency: 'USD', units: 50 });
    assert.deepEqual(terms.total, { currency: 'USD', units: 2048 });
    // The store called it an estimate, so the person approves a ceiling.
    assert.equal(terms.totalIsFinal, false);
    assert.equal(terms.paymentMethod, 'vaulted_card');
    assert.equal(terms.mode, 'handoff');
  });

  it('confirms only when asked to, and hands back the store order id', async () => {
    asked = [];
    answer = { status: 'order_placed', reply: 'Order placed.', products: [], carts: [CART], links: [], order_id: 'ord_9' };
    const terms = await adapter().quote(
      {
        itemId: 'opencommerce:p_0a02f4ebb745@Amazon',
        quantity: 2,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX' } },
      },
      context,
    );
    const placed = await adapter().startOrder(
      { terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' },
      context,
    );
    assert.equal(placed.merchantOrderId, 'ord_9');
    const confirm = asked.find((entry) => entry.confirm === true);
    assert.ok(confirm, 'the confirmation carries confirm: true');
  });

  it('hands back the approval link instead of claiming an order', async () => {
    answer = {
      status: 'approval_sent',
      reply: 'Approve to pay.',
      products: [],
      carts: [CART],
      links: [{ kind: 'approval', url: 'https://vault.agentcard.sh/approve/coa_1' }],
      order_id: null,
    };
    const terms = await adapter().quote(
      {
        itemId: 'opencommerce:p_0a02f4ebb745@Amazon',
        quantity: 2,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX' } },
      },
      context,
    );
    await assert.rejects(
      adapter().startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { approval_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
        return true;
      },
    );
  });

  it('refuses a search that found nothing, in the store own words', async () => {
    answer = { status: 'needs_input', reply: 'I could not find that at any store.', products: [], carts: [], links: [] };
    await assert.rejects(
      adapter().search({ query: 'a unicorn', limit: 5 }, context),
      /opencommerce found nothing to buy: I could not find that at any store\./,
    );
  });
});
