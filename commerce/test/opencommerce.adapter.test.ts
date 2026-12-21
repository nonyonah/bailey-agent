/**
 * opencommerce over a fake Agentcard, in the shapes the live API answers with.
 *
 * What is being checked is the seam: a search is the shopper's words, a quote is
 * the cart Agentcard built with the store's own total, and a confirmation is the
 * same call with `confirm: true` — never sent before the person approved. Two
 * details of the live server are load-bearing: it only finds the shelf it just
 * showed when the conversation id comes back, and it picks by position in that
 * shelf ("the second one"), not by product id.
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

const CATALOG = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  store: { id: 'amazon', name: 'Amazon' },
  items: [
    {
      id: 'https://www.amazon.com/dp/B00NTCH52W',
      ref: 'p_0a02f4ebb745',
      name: 'Amazon Basics 20-Pack AA Alkaline Batteries',
      priceCents: 999,
      currency: 'usd',
      image_url: 'https://files.example/batteries.png',
      url: 'https://www.amazon.com/dp/B00NTCH52W',
      store: { id: 'amazon', name: 'Amazon', domain: 'amazon.com' },
    },
    {
      id: 'https://www.amazon.com/dp/B01N5IB20Q',
      ref: 'p_second',
      name: 'Duracell Coppertop AA Batteries, 6 Count',
      priceCents: 1572,
      currency: 'usd',
      url: 'https://www.amazon.com/dp/B01N5IB20Q',
      store: { id: 'amazon', name: 'Amazon', domain: 'amazon.com' },
    },
    {
      id: 'flight_1',
      ref: 'p_flight_1',
      name: 'Lagos to London, 12 Jan, one way',
      priceCents: 78000,
      currency: 'usd',
      store: { id: 'airline', name: 'Airline' },
    },
  ],
};

const CART = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  store: { id: 'amazon', name: 'Amazon' },
  currency: 'usd',
  items: [
    {
      name: 'Amazon Basics 20-Pack AA Alkaline Batteries',
      qty: 2,
      priceCents: 999,
      lineTotalCents: 1998,
      product_id: 'https://www.amazon.com/dp/B00NTCH52W',
      ref: 'p_0a02f4ebb745',
      url: 'https://www.amazon.com/dp/B00NTCH52W',
      line_id: 'line_1',
    },
  ],
  subtotalCents: 1998,
  serviceFeesCents: 50,
  totalCents: 2048,
  estimatedTotalCents: 2048,
  totalIsEstimate: true,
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

function quoteRequest(itemId = 'opencommerce:p_0a02f4ebb745@Amazon', quantity = 2) {
  return {
    itemId,
    quantity,
    mode: 'handoff' as const,
    delivery: {
      type: 'address' as const,
      address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX' },
    },
  };
}

/** A search, so the adapter knows the shelf a pick refers to. */
async function shelf(one: OpencommerceAdapter) {
  answer = { status: 'needs_input', reply: 'Here are three.', conversation_id: 'conv_1', catalog: CATALOG, cart: null, carts: [] };
  await one.search({ query: 'AA batteries', limit: 10 }, context);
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
    const one = adapter();
    await shelf(one);
    assert.equal(asked[0]?.ask, 'AA batteries');
    assert.equal(asked[0]?.external_user_id, 'shopper-1');
    // A flight is a product like any other, and carries no page.
    const found = await one.search({ query: 'AA batteries', limit: 10 }, context);
    assert.equal(found.items.length, 3);
    assert.equal(found.items[0]?.id, 'opencommerce:p_0a02f4ebb745@Amazon');
    assert.deepEqual(found.items[0]?.price, { currency: 'USD', units: 999 });
    assert.equal(found.items[2]?.url, '');
  });

  it('carries the conversation the last answer opened', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    assert.equal(asked[0]?.conversation_id, undefined, 'the first call opens the conversation');
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);
    assert.equal(asked[1]?.conversation_id, 'conv_1', 'the pick finds the shelf it saw');
  });

  it('picks by position, with the quantity stated', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);
    assert.equal(asked[1]?.ask, 'the first one, quantity 2');
    assert.equal(asked[1]?.product_id, 'p_0a02f4ebb745');

    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.equal(asked[2]?.ask, 'the second one, quantity 1');
  });

  it('quotes the cart the store built, with its own total and fees', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    assert.deepEqual(terms.subtotal, { currency: 'USD', units: 1998 });
    assert.deepEqual(terms.fees.service, { currency: 'USD', units: 50 });
    assert.deepEqual(terms.total, { currency: 'USD', units: 2048 });
    // The store called it an estimate, so the person approves a ceiling.
    assert.equal(terms.totalIsFinal, false);
    assert.equal(terms.paymentMethod, 'vaulted_card');
    assert.equal(terms.mode, 'handoff');
  });

  it('shows a product from the shelf it already has, without another call', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    const detail = await one.item('opencommerce:p_second@Amazon', context);
    assert.equal(asked.length, 1, 'the search is the only call');
    assert.equal(detail.title, 'Duracell Coppertop AA Batteries, 6 Count');
    assert.deepEqual(detail.price, { currency: 'USD', units: 1572 });
  });

  it('confirms only when asked to, and hands back the store order id', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_9', cart: CART, carts: [CART] };
    const placed = await one.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' },
      context,
    );
    assert.equal(placed.merchantOrderId, 'ord_9');
    const confirm = asked.find((entry) => entry.confirm === true);
    assert.ok(confirm, 'the confirmation carries confirm: true');
    assert.equal(confirm?.ask, 'yes, place the order');
    assert.equal(confirm?.conversation_id, 'conv_1');
  });

  it('hands back the approval link instead of claiming an order', async () => {
    const one = adapter();
    await shelf(one);
    answer = {
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
      order_id: null,
    };
    const terms = await one.quote(quoteRequest(), context);
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { approval_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
        return true;
      },
    );
  });

  it('refuses a pick from a shelf it no longer has', async () => {
    await assert.rejects(
      adapter().quote(quoteRequest(), context),
      /search again and pick from the new list/,
    );
  });

  it('refuses a search that found nothing, in the store own words', async () => {
    answer = { status: 'needs_input', reply: 'I could not find that at any store.', conversation_id: 'conv_5', catalog: { items: [] }, cart: null, carts: [] };
    await assert.rejects(
      adapter().search({ query: 'a unicorn', limit: 5 }, context),
      /opencommerce found nothing to buy: I could not find that at any store\./,
    );
  });
});
