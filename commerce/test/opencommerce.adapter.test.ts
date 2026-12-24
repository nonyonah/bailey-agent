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
/** A queue of answers, for a conversation that takes several turns. */
let script: Array<Record<string, unknown>> = [];
/** What GET /api/v2/kyc answers, and which shopper it was asked for. */
let kyc: Record<string, unknown> = {};
let kycAsked: string[] = [];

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
      name: 'Air Peace Limited: LOS→ABV nonstop, 6:30am to 7:50am',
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

/** The same shelf's second product, alone in its own cart at one. */
const CART_SECOND = {
  merchant: 'retail',
  merchant_name: 'Amazon',
  store: { id: 'amazon', name: 'Amazon' },
  currency: 'usd',
  items: [
    {
      name: 'Duracell Coppertop AA Batteries, 6 Count',
      qty: 1,
      priceCents: 1572,
      lineTotalCents: 1572,
      product_id: 'https://www.amazon.com/dp/B01N5IB20Q',
      ref: 'p_second',
      url: 'https://www.amazon.com/dp/B01N5IB20Q',
      line_id: 'line_2',
    },
  ],
  subtotalCents: 1572,
  serviceFeesCents: 0,
  totalCents: 1572,
  totalIsEstimate: false,
};

/** The first product alone at one, for a quote that asks for one. */
const CART_ONE = {
  ...CART,
  items: [{ ...CART.items[0], qty: 1, lineTotalCents: 999 }],
  subtotalCents: 999,
  totalCents: 1049,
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
        return send(200, script.length > 0 ? (script.shift() as Record<string, unknown>) : answer);
      }
      if (url.pathname === '/api/v2/kyc') {
        kycAsked.push(url.searchParams.get('user_id') ?? '');
        return send(200, kyc);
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
  script = [];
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

    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_SECOND, carts: [CART_SECOND] };
    await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.equal(asked[2]?.ask, 'the second one, quantity 1');
  });

  it('prices the second product, never the basket the conversation still holds', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);

    // The server answers the next pick with the basket it already had open; the
    // old basket is dropped and the same pick made again.
    script = [
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_SECOND, carts: [CART_SECOND] },
    ];
    const terms = await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);

    assert.equal(terms.title, 'Duracell Coppertop AA Batteries, 6 Count');
    assert.deepEqual(terms.total, { currency: 'USD', units: 1572 });
    assert.equal(terms.quantity, 1);
    assert.equal(asked[2]?.ask, 'the second one, quantity 1');
    assert.equal(asked[3]?.ask, 'clear the cart');
    assert.equal(asked[3]?.product_id, undefined);
    assert.equal(asked[3]?.conversation_id, 'conv_1');
    assert.equal(asked[4]?.ask, 'the second one, quantity 1');
    assert.equal(asked[4]?.conversation_id, 'conv_1');
    assert.equal(asked[4]?.product_id, 'p_second');
  });

  it('confirms the clear when the store asks, then picks again', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);

    script = [
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: "Clear your Amazon cart (AA batteries)? You can't undo a clear.", conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_SECOND, carts: [CART_SECOND] },
    ];
    const terms = await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.deepEqual(terms.total, { currency: 'USD', units: 1572 });
    assert.equal(asked[3]?.ask, 'clear the cart');
    assert.equal(asked[4]?.ask, 'yes');
    assert.equal(asked[5]?.ask, 'the second one, quantity 1');
  });

  it('finds the product again when a fresh conversation lists it under a new id', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);

    const freshCatalog = {
      ...CATALOG,
      items: CATALOG.items.map((item) => (item.ref === 'p_second' ? { ...item, ref: 'p_second_new' } : item)),
    };
    const freshCart = {
      ...CART_SECOND,
      items: [{ ...CART_SECOND.items[0], ref: 'p_second_new' }],
    };
    // The old basket survives the clear, and the pick made again still answers
    // with it: only then does the pick move to a clean conversation.
    script = [
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'Here are three.', conversation_id: 'conv_9', catalog: freshCatalog, cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_9', cart: freshCart, carts: [freshCart] },
    ];
    const terms = await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.equal(terms.title, 'Duracell Coppertop AA Batteries, 6 Count');
    assert.deepEqual(terms.total, { currency: 'USD', units: 1572 });
    assert.equal(asked[5]?.new_order, true);
    assert.equal(asked[5]?.ask, 'AA batteries');
    assert.equal(asked[5]?.conversation_id, undefined);
    assert.equal(asked[5]?.product_id, undefined);
    assert.equal(asked[6]?.ask, 'the second one, quantity 1');
    assert.equal(asked[6]?.conversation_id, 'conv_9');
    assert.equal(asked[6]?.product_id, 'p_second_new');
  });

  it('keeps the shelf the person saw when a clean conversation lacks the product', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);

    const empty = { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] };
    const stale = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    script = [
      stale,
      empty,
      stale,
      // The clean conversation answers with another shelf that lacks the product.
      { status: 'needs_input', reply: 'Here is something else.', conversation_id: 'conv_7', catalog: { items: [CATALOG.items[0]] }, cart: null, carts: [] },
    ];
    await assert.rejects(one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context), /no longer lists that product/);
    assert.equal(asked[5]?.new_order, true);
    assert.equal(asked[5]?.conversation_id, undefined);

    // The shelf the person saw is still the one a pick is read against.
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_SECOND, carts: [CART_SECOND] };
    const terms = await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.deepEqual(terms.total, { currency: 'USD', units: 1572 });
    assert.equal(asked[6]?.ask, 'the second one, quantity 1');
    assert.equal(asked[6]?.conversation_id, 'conv_1');
    assert.equal(asked[6]?.product_id, 'p_second');
  });

  it('quotes the quantity asked for when the store adds the item to the old basket', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_ONE, carts: [CART_ONE] };
    const first = await one.quote(quoteRequest('opencommerce:p_0a02f4ebb745@Amazon', 1), context);
    assert.equal(first.quantity, 1);
    assert.deepEqual(first.total, { currency: 'USD', units: 1049 });

    // The same pick again: the server adds it to the open basket and answers two,
    // so the count is set rather than added.
    script = [
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'The quantity is set to 1.', conversation_id: 'conv_1', cart: CART_ONE, carts: [CART_ONE] },
    ];
    const second = await one.quote(quoteRequest('opencommerce:p_0a02f4ebb745@Amazon', 1), context);
    assert.equal(second.quantity, 1);
    assert.deepEqual(second.total, { currency: 'USD', units: 1049 });
    assert.equal(asked[3]?.ask, 'set the quantity to 1');
    assert.equal(asked[3]?.product_id, undefined);
    assert.equal(asked[3]?.conversation_id, 'conv_1');
  });

  it('prices a new item after an order instead of the order basket', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_9', cart: CART, carts: [CART] };
    await one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context);

    // After the order the conversation still answers with the ordered basket.
    script = [
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_SECOND, carts: [CART_SECOND] },
    ];
    const next = await one.quote(quoteRequest('opencommerce:p_second@Amazon', 1), context);
    assert.equal(next.title, 'Duracell Coppertop AA Batteries, 6 Count');
    assert.deepEqual(next.total, { currency: 'USD', units: 1572 });
    assert.equal(asked[4]?.ask, 'clear the cart');
    assert.equal(asked[5]?.ask, 'the second one, quantity 1');
  });

  it('refuses a cart the store priced at another quantity', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART_ONE, carts: [CART_ONE] };
    await one.quote(quoteRequest('opencommerce:p_0a02f4ebb745@Amazon', 1), context);
    // Every answer from here on holds two of the item, whatever was asked.
    const empty = { status: 'needs_input', reply: 'Your cart is empty.', conversation_id: 'conv_1', cart: null, carts: [] };
    const fresh = { status: 'needs_input', reply: 'Here are three.', conversation_id: 'conv_2', catalog: CATALOG, cart: null, carts: [] };
    const two = { status: 'needs_input', reply: 'At Amazon: $20.48.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const twoFresh = { ...two, conversation_id: 'conv_2' };
    script = [two, two, empty, two, fresh, twoFresh];
    await assert.rejects(
      one.quote(quoteRequest('opencommerce:p_0a02f4ebb745@Amazon', 1), context),
      /priced that at quantity 2 instead of 1/,
    );
  });

  it('answers the store that asks who and where with the quote address', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    script = [
      {
        status: 'needs_input',
        reply: 'shop.example needs your delivery address, full name, email and phone number for the order.',
        conversation_id: 'conv_1',
        next_action: 'shipping_details',
        cart: null,
        carts: [],
      },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
    ];
    const terms = await one.quote(
      {
        ...quoteRequest(),
        delivery: {
          type: 'address',
          address: {
            name: 'A',
            phone: '+1',
            street: '1 Main',
            city: 'Austin',
            state: 'TX',
            postalCode: '78701',
            country: 'US',
            email: 'a@example.com',
          },
        },
      },
      context,
    );
    assert.deepEqual(terms.total, { currency: 'USD', units: 2048 });
    assert.equal(asked[1]?.ask, 'the first one, quantity 2');
    assert.equal(asked[2]?.ask, 'Full name: A. Delivery address: 1 Main, Austin, TX, 78701, US. Email: a@example.com. Phone: +1.');
    assert.equal(asked[2]?.conversation_id, 'conv_1');
    assert.equal(asked[2]?.product_id, undefined);
  });

  it('answers the store one detail at a time until it builds the cart', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    script = [
      { status: 'needs_input', reply: 'shop.example needs your delivery address, full name, email and phone number for the order.', conversation_id: 'conv_1', next_action: 'shipping_details', cart: null, carts: [] },
      { status: 'needs_input', reply: 'shop.example needs your full name for the order. What should I use?', conversation_id: 'conv_1', next_action: 'guest_details', cart: null, carts: [] },
      { status: 'needs_input', reply: 'What email should the order use?', conversation_id: 'conv_1', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] },
    ];
    const terms = await one.quote(
      {
        ...quoteRequest(),
        delivery: {
          type: 'address',
          address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX', email: 'a@example.com' },
        },
      },
      context,
    );
    assert.deepEqual(terms.total, { currency: 'USD', units: 2048 });
    assert.equal(asked[2]?.ask, 'Full name: A. Delivery address: 1 Main, Austin, TX. Email: a@example.com. Phone: +1.');
    assert.equal(asked[3]?.ask, 'Full name: A.');
    assert.equal(asked[4]?.ask, 'Email: a@example.com.');
  });

  it('stops when the store cannot match the address, in its own words', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    script = [
      { status: 'needs_input', reply: 'shop.example needs your delivery address, full name, email and phone number for the order.', conversation_id: 'conv_1', next_action: 'shipping_details', cart: null, carts: [] },
      {
        status: 'needs_input',
        reply: "The store couldn't match that address, so I can't ship it yet. Could you check the street address and send it again with the house number, street, city and postal code?",
        conversation_id: 'conv_1',
        cart: null,
        carts: [],
      },
    ];
    await assert.rejects(
      one.quote(
        {
          ...quoteRequest(),
          delivery: {
            type: 'address',
            address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX', email: 'a@example.com', postalCode: '78701' },
          },
        },
        context,
      ),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'invalid_input');
        assert.match(error.message, /could not use that address/);
        assert.match(error.message, /couldn't match that address/);
        return true;
      },
    );
    assert.equal(asked.length, 3, 'the address was sent once, not repeated at the same store');
  });

  it('asks for the email when the store needs one and the address has none', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    script = [
      {
        status: 'needs_input',
        reply: 'retail.era.ca needs your delivery address, full name, email and phone number for the order. Send them over when you are ready.',
        conversation_id: 'conv_1',
        next_action: 'shipping_details',
        cart: null,
        carts: [],
      },
    ];
    await assert.rejects(
      one.quote(quoteRequest(), context),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'invalid_input', 'the store was not unavailable; it asked for a field');
        assert.match(error.message, /needs the email before it prices the order/);
        assert.match(error.message, /quote it again with the email in the delivery address/);
        assert.match(error.message, /retail\.era\.ca needs your delivery address/);
        assert.deepEqual(error.details?.missing, ['email']);
        return true;
      },
    );
    assert.equal(asked.length, 2, 'nothing was invented to answer it');
  });

  it('asks for the postal code when the store cannot match the address without one', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    script = [
      { status: 'needs_input', reply: 'shop.example needs your delivery address, full name, email and phone number for the order.', conversation_id: 'conv_1', next_action: 'shipping_details', cart: null, carts: [] },
      {
        status: 'needs_input',
        reply: 'I couldn\'t find "1 Main, Austin, TX" as a street address. Could you send the full delivery address with its city, state or region, and postal code? Your name, email and phone are noted for the order.',
        conversation_id: 'conv_1',
        cart: null,
        carts: [],
      },
    ];
    await assert.rejects(
      one.quote(
        {
          ...quoteRequest(),
          delivery: {
            type: 'address',
            address: { name: 'A', phone: '+1', street: '1 Main', city: 'Austin', state: 'TX', email: 'a@example.com' },
          },
        },
        context,
      ),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'invalid_input');
        assert.match(error.message, /needs the postal code before it prices the order/);
        assert.match(error.message, /quote it again with the postal code in the delivery address/);
        assert.deepEqual(error.details?.missing, ['postal code']);
        return true;
      },
    );
    assert.equal(asked.length, 3, 'the address went to the store once');
  });

  it('says a store that blocked the visit is blocked, not unavailable', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = {
      status: 'declined',
      decline_code: 'bot_wall',
      reply: 'The purchase at ebay.com stopped because the store showed a security check that only a person can answer. Nothing was charged. The same item was not found at another store we can buy from.',
      conversation_id: 'conv_1',
      cart: null,
      carts: [],
    };
    await assert.rejects(
      one.quote(quoteRequest(), context),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'merchant_blocked');
        assert.match(error.message, /security check that only a person can answer/);
        assert.equal(error.details?.decline_code, 'bot_wall');
        return true;
      },
    );
  });

  it('says a store that declined to price the item is unsupported, with its own words', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = {
      status: 'declined',
      decline_code: 'out_of_stock',
      reply: 'The store has sold out of that item. Nothing was charged.',
      conversation_id: 'conv_1',
      cart: null,
      carts: [],
    };
    await assert.rejects(
      one.quote(quoteRequest(), context),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'merchant_unsupported');
        assert.match(error.message, /sold out of that item/);
        assert.equal(error.details?.decline_code, 'out_of_stock');
        return true;
      },
    );
  });

  it('asks for the address rather than guessing when a store ships to a street', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = {
      status: 'needs_input',
      reply: 'shop.example needs your delivery address, full name, email and phone number for the order.',
      conversation_id: 'conv_1',
      next_action: 'shipping_details',
      cart: null,
      carts: [],
    };
    await assert.rejects(
      one.quote(
        {
          itemId: 'opencommerce:p_0a02f4ebb745@Amazon',
          quantity: 2,
          mode: 'handoff',
          delivery: { type: 'coordinates', coordinates: { latitude: 6.45, longitude: 3.39 } },
        },
        context,
      ),
      /quote it with the address/,
    );
    assert.equal(asked.length, 2, 'nothing was sent to answer a question there is no address for');
  });

  it('confirms in the conversation the quote built, even after another search', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    // A search since the quote opened another conversation with another shelf.
    script = [
      { status: 'needs_input', reply: 'Here are three.', conversation_id: 'conv_2', catalog: CATALOG, cart: null, carts: [] },
      { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_11', cart: CART, carts: [CART] },
    ];
    await one.search({ query: 'AA batteries', limit: 10 }, context);
    const placed = await one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context);
    assert.equal(placed.merchantOrderId, 'ord_11');
    const confirm = asked.find((entry) => entry.confirm === true);
    assert.equal(confirm?.conversation_id, 'conv_1');
    assert.equal(confirm?.thread_id, asked[0]?.thread_id, 'the confirm stays on the quote thread, not the later search');
    assert.notEqual(confirm?.thread_id, asked.find((entry) => entry.ask === 'AA batteries' && entry !== asked[0])?.thread_id);
    assert.equal(confirm?.product_id, 'p_0a02f4ebb745');
  });

  it('confirms a flight on its own thread after a later hotel search', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    const flightThread = asked[0]?.thread_id;
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_flight', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'needs_input', reply: 'Here are hotels.', conversation_id: 'conv_hotel', catalog: CATALOG, cart: null, carts: [] };
    await one.search({ query: 'a hotel in Lagos for 2 nights', limit: 5 }, context);
    const hotelThread = asked.at(-1)?.thread_id;
    assert.notEqual(hotelThread, flightThread);
    answer = {
      status: 'order_placed',
      reply: 'Flight booked, reference AB123.',
      conversation_id: 'conv_flight',
      order_id: 'ord_flight',
      cart: CART,
      carts: [CART],
    };
    const placed = await one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context);
    const confirm = asked.find((entry) => entry.confirm === true);
    assert.equal(confirm?.thread_id, flightThread);
    assert.equal(confirm?.conversation_id, 'conv_flight');
    assert.notEqual(confirm?.thread_id, hotelThread);
    assert.equal(placed.reply, 'Flight booked, reference AB123.');
  });

  it('drops an open purchase without a vendor id', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_flight', cart: CART, carts: [CART] };
    await one.quote(quoteRequest(), context);
    answer = { status: 'needs_input', reply: 'Here are hotels.', conversation_id: 'conv_hotel', catalog: CATALOG, cart: null, carts: [] };
    await one.search({ query: 'a hotel in Lagos for 2 nights', limit: 5 }, context);
    const held = new Set(asked.map((entry) => entry.thread_id));
    answer = { status: 'needs_input', reply: 'Cleared.', conversation_id: 'conv_new', cart: null, carts: [] };
    const cleared = await one.clearCart(context, 0);
    const drops = asked.filter((entry) => entry.ask === 'clear the cart');
    assert.equal(cleared.cleared, drops.length);
    assert.ok(drops.length >= 2, 'each open purchase is dropped');
    assert.equal(drops.every((entry) => entry.new_order === true && entry.confirm === undefined), true);
    assert.deepEqual(new Set(drops.map((entry) => entry.thread_id)), held);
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

  it('hands back the approval link the sandbox states on a declined answer', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    // The sandbox stops at payment and names the approval it would have asked for:
    // the link is the person's next step, not a decline to report.
    answer = {
      status: 'declined',
      reply: 'Approve the payment on your device: https://vault.agentcard.sh/approve/coa_1 Your purchase is in sandbox mode, so nothing is charged and no order is placed.',
      decline_code: 'vault_approval_required',
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { approval_url?: string; decline_code?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
        assert.equal(error.details?.decline_code, 'vault_approval_required');
        return true;
      },
    );
  });

  it('hands back the verification link when the store needs the shopper verified', async () => {
    asked = [];
    kycAsked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = {
      status: 'declined',
      reply: 'Checkout says identity verification is needed before it can place this order.',
      decline_code: 'kyc_required',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    };
    kyc = { object: 'kyc', status: 'requires_verification', iframe_url: 'https://in.sumsub.com/websdk/p/kyc_1' };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u', vaultUserId: 'usr_7g8h9i' }, context),
      (error: Error & { code?: string; details?: { verification_url?: string; kyc_status?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.verification_url, 'https://in.sumsub.com/websdk/p/kyc_1');
        assert.equal(error.details?.kyc_status, 'requires_verification');
        return true;
      },
    );
    assert.deepEqual(kycAsked, ['usr_7g8h9i'], 'the check is read for the shopper the vault linked');
  });

  it('confirms again once the identity check has passed', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    script = [
      { status: 'declined', reply: 'Identity verification is needed.', decline_code: 'kyc_required', conversation_id: 'conv_1', cart: CART, carts: [CART], order_id: null },
      { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_kyc', cart: CART, carts: [CART] },
    ];
    kyc = { object: 'kyc', status: 'approved' };
    const placed = await one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u', vaultUserId: 'usr_7g8h9i' }, context);
    assert.equal(placed.merchantOrderId, 'ord_kyc');
    assert.equal(asked.filter((entry) => entry.confirm === true).length, 2, 'the same yes confirms again once the check passed');
  });

  it('waits when the identity check is still under review', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'declined', reply: 'Identity verification is needed.', decline_code: 'kyc_required', conversation_id: 'conv_1', cart: CART, carts: [CART], order_id: null };
    kyc = { object: 'kyc', status: 'pending' };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u', vaultUserId: 'usr_7g8h9i' }, context),
      (error: Error & { code?: string; details?: { verification_url?: string; kyc_status?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.verification_url, undefined);
        assert.equal(error.details?.kyc_status, 'pending');
        return true;
      },
    );
  });

  it('resumes the thread when the process has no conversation id to send', async () => {
    asked = [];
    const first = adapter();
    await shelf(first);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await first.quote(quoteRequest(), context);
    // A restart loses the in-memory thread; the shopper's chat still holds the purchase.
    const restarted = adapter();
    answer = { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_resumed', cart: CART, carts: [CART] };
    const placed = await restarted.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context);
    assert.equal(placed.merchantOrderId, 'ord_resumed');
    const confirm = asked[asked.length - 1] as Record<string, unknown>;
    assert.equal(confirm.conversation_id, undefined);
    assert.equal(confirm.resume, true, 'the thread is resumed instead of starting a new conversation');
  });

  it('says plainly when the sandbox stops before payment, with no link to send', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = {
      status: 'declined',
      reply: "I couldn't place the order. This connection is in test mode, so it can't pay a real store. Nothing was charged.",
      decline_code: 'sandbox_mode',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { decline_code?: string } }) => {
        assert.equal(error.code, 'payment_failed');
        assert.equal(error.details?.decline_code, 'sandbox_mode');
        assert.match(error.message, /test mode/i);
        assert.match(error.message, /nothing was charged and no order was placed/i);
        return true;
      },
    );
  });

  it('confirms once more when the store re-prices the cart at the confirm', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    const repriced = { ...CART, serviceFeesCents: 150, totalCents: 2148, hash: 'cart_hash_2' };
    script = [
      { status: 'needs_input', reply: 'The total is now $21.48.', next_action: 'confirm', conversation_id: 'conv_1', cart: repriced, carts: [repriced] },
      { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_12', cart: repriced, carts: [repriced] },
    ];
    const placed = await one.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#x', maxSpend: { currency: 'USD', units: 2500 }, userRefHash: 'u' },
      context,
    );
    assert.equal(placed.merchantOrderId, 'ord_12');
    assert.equal(asked.filter((entry) => entry.confirm === true).length, 2, 'the same yes confirms the re-priced cart');
  });

  it('does not confirm again when the re-priced cart is above what was approved', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    const dearer = { ...CART, subtotalCents: 2998, totalCents: 3048, hash: 'cart_hash_3' };
    answer = { status: 'needs_input', reply: 'The total is now $30.48.', next_action: 'confirm', conversation_id: 'conv_1', cart: dearer, carts: [dearer] };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      /above the 20\.48 USD approved/,
    );
    assert.equal(asked.filter((entry) => entry.confirm === true).length, 1, 'nothing is confirmed above the ceiling');
  });

  it('asks for a fresh approval link when the one sent ran out', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    script = [
      { status: 'declined', reply: 'The approval link ran out.', decline_code: 'vault_approval_expired', conversation_id: 'conv_1', cart: CART, carts: [CART] },
      { status: 'approval_sent', reply: 'Approve to pay.', conversation_id: 'conv_1', cart: CART, carts: [CART], approval_url: 'https://vault.agentcard.sh/approve/coa_2' },
    ];
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { approval_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.approval_url, 'https://vault.agentcard.sh/approve/coa_2');
        return true;
      },
    );
    assert.equal(asked.filter((entry) => entry.confirm === true).length, 2, 'the same yes asks for a fresh link');
  });

  it('reports a confirmation the store left waiting as a refusal, not a store outage', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = {
      status: 'needs_input',
      reply: 'This is a test purchase, so nothing was ordered and nothing was charged. The checkout can\'t place real flight orders here, so this flight hasn\'t been booked.',
      next_action: 'confirm',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { reply?: string } }) => {
        assert.equal(error.code, 'payment_failed');
        assert.match(error.message, /a test purchase, so nothing was ordered and nothing was charged/);
        assert.ok(error.details?.reply?.includes('test purchase'));
        return true;
      },
    );
    assert.equal(asked.filter((entry) => entry.confirm === true).length, 1, 'the same cart is not confirmed twice');
  });

  it('reports the sandbox end after the person approved, naming the approval', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = {
      status: 'approved_not_charged',
      reply: 'Approved. Not charged: this is a sandbox purchase, so the card was never sent to the store.',
      decline_code: 'sandbox_mode',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      order_id: null,
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { approved_not_charged?: boolean } }) => {
        assert.equal(error.code, 'payment_failed');
        assert.equal(error.details?.approved_not_charged, true);
        assert.match(error.message, /the person approved/i);
        assert.match(error.message, /nothing was charged and no order was placed/i);
        return true;
      },
    );
  });

  it('reads a store that is still placing the order as an outcome to read again', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'placing', reply: 'Placing your order.', conversation_id: 'conv_1', cart: CART, carts: [CART], order_id: null };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'outcome_unknown');
        assert.match(error.message, /placing the order/i);
        return true;
      },
    );
  });

  it('hands back the add-card link when the vault has no card yet', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = {
      status: 'needs_card',
      reply: 'Add a card to pay.',
      conversation_id: 'conv_1',
      cart: CART,
      carts: [CART],
      add_card_url: 'https://vault.agentcard.sh/card/coa_2',
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      (error: Error & { code?: string; details?: { add_card_url?: string } }) => {
        assert.equal(error.code, 'approval_required');
        assert.equal(error.details?.add_card_url, 'https://vault.agentcard.sh/card/coa_2');
        return true;
      },
    );
  });

  it('refuses a confirmation the store answered with another cart', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    answer = { status: 'order_placed', reply: 'Order placed.', conversation_id: 'conv_1', order_id: 'ord_10', cart: CART_SECOND, carts: [CART_SECOND] };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      /confirmed a different cart than the one quoted/,
    );
  });

  it('refuses a confirmation whose total rose above what was approved', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Added.', conversation_id: 'conv_1', cart: CART, carts: [CART] };
    const terms = await one.quote(quoteRequest(), context);
    const dearer = { ...CART, subtotalCents: 2998, totalCents: 3048 };
    answer = {
      status: 'approval_sent',
      reply: 'Approve to pay.',
      conversation_id: 'conv_1',
      cart: dearer,
      carts: [dearer],
      approval_url: 'https://vault.agentcard.sh/approve/coa_1',
    };
    await assert.rejects(
      one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      /above the 20\.48 USD approved/,
    );
  });

  it('answers the airline one question at a time until the seat is priced', async () => {
    asked = [];
    script = [];
    const one = adapter();
    await shelf(one);
    // A seat is not a parcel: the store asks who is flying, one question at a time,
    // and builds no cart until it has all five answers.
    script = [
      { status: 'needs_input', reply: "Flights needs the traveler's full name as on their ID and the traveler's date of birth.", conversation_id: 'conv_f', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Thanks. What gender is shown on your ID, m or f?', conversation_id: 'conv_f', cart: null, carts: [] },
      { status: 'needs_input', reply: 'What email address should the booking use?', conversation_id: 'conv_f', cart: null, carts: [] },
      { status: 'needs_input', reply: 'What phone number should the booking use?', conversation_id: 'conv_f', cart: null, carts: [] },
      // The airline forgets the pick once the traveler is saved and asks for the
      // flight by its departure time, which is why the time is read off the name.
      { status: 'needs_input', reply: 'Your traveler details are saved. Which flight do you want? Reply with the time, for example "the 6:30am".', conversation_id: 'conv_f', cart: null, carts: [] },
      { status: 'needs_input', reply: 'Do you want the 6:30am flight for $86.60?', conversation_id: 'conv_f', cart: null, carts: [] },
      {
        status: 'needs_input',
        reply: 'At Flights: Air Peace LOS to ABV, $86.60.',
        conversation_id: 'conv_f',
        next_action: 'confirm',
        cart: {
          merchant: 'flights',
          merchant_name: 'Flights',
          currency: 'usd',
          items: [{ name: 'Air Peace Limited: LOS→ABV nonstop, 6:30am to 7:50am', qty: 1, priceCents: 8660, lineTotalCents: 8660, ref: 'p_flight_1' }],
          subtotalCents: 8660,
          serviceFeesCents: 217,
          totalCents: 8877,
          totalIsEstimate: false,
        },
        carts: [],
      },
    ];
    const terms = await one.quote(
      {
        itemId: 'opencommerce:p_flight_1@Airline',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'A', phone: '+2348012345678', street: '1 Main', city: 'Lagos', state: 'Lagos' } },
        traveler: { name: 'Nonso Onah', dateOfBirth: '1990-05-12', gender: 'm', email: 'nonso@example.com', phone: '+2348012345678' },
      },
      context,
    );
    // The pick, then the five answers the airline asked for, in its own order. The
    // flight is the third product on the shelf the search returned.
    assert.equal(asked[1]?.ask, 'the third one, quantity 1');
    assert.equal(asked[2]?.ask, 'the traveler is Nonso Onah, born 1990-05-12');
    assert.equal(asked[3]?.ask, 'm');
    assert.equal(asked[4]?.ask, 'nonso@example.com');
    assert.equal(asked[5]?.ask, '+2348012345678');
    assert.equal(asked[6]?.ask, 'the 6:30am');
    assert.equal(asked[7]?.ask, 'yes');
    assert.deepEqual(terms.total, { currency: 'USD', units: 8877 });
    assert.deepEqual(terms.fees.service, { currency: 'USD', units: 217 });
    // What the person approves is who is flying, not where a parcel goes.
    assert.equal(terms.delivery.summary, 'Nonso Onah, born 1990-05-12');
    assert.equal(terms.traveler?.name, 'Nonso Onah');
  });

  it('sends the quoted passenger when the booking asks for them again', async () => {
    asked = [];
    script = [];
    const one = adapter();
    await shelf(one);
    const flight = {
      merchant: 'flights',
      merchant_name: 'Flights',
      currency: 'usd',
      items: [{ name: 'Air Peace Limited: LOS→ABV nonstop, 6:30am to 7:50am', qty: 1, priceCents: 8660, lineTotalCents: 8660, ref: 'p_flight_1' }],
      subtotalCents: 8660,
      serviceFeesCents: 217,
      totalCents: 8877,
      totalIsEstimate: false,
    };
    answer = { status: 'needs_input', reply: 'At Flights: Air Peace LOS to ABV, $86.60.', conversation_id: 'conv_f', next_action: 'confirm', cart: flight, carts: [flight] };
    const terms = await one.quote(
      {
        itemId: 'opencommerce:p_flight_1@Airline',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'A', phone: '+2348012345678', street: '1 Main', city: 'Lagos', state: 'Lagos' } },
        traveler: { name: 'Chinonso Emmanuel Onah', dateOfBirth: '1994-11-25', gender: 'm', email: 'nonyonah@gmail.com', phone: '+2348153324197' },
      },
      context,
    );
    script = [
      {
        status: 'needs_input',
        reply: "I can't book yet because I don't have the passenger's details. What's their full legal name, as it appears on their ID?",
        conversation_id: 'conv_f',
        next_action: 'confirm',
        cart: flight,
        carts: [flight],
      },
      { status: 'needs_input', reply: 'Passenger saved. Say yes to place the order.', conversation_id: 'conv_f', next_action: 'confirm', cart: flight, carts: [flight] },
      { status: 'order_placed', reply: 'Booked.', conversation_id: 'conv_f', order_id: 'ord_flight', cart: flight, carts: [flight] },
    ];
    const placed = await one.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context);
    assert.equal(placed.merchantOrderId, 'ord_flight');
    const told = asked.find((entry) => String(entry.ask).includes('Chinonso Emmanuel Onah'));
    assert.equal(told?.confirm, undefined);
    assert.match(String(told?.ask), /1994-11-25/);
    assert.match(String(told?.ask), /nonyonah@gmail.com/);
    assert.match(String(told?.ask), /\+2348153324197/);
    const confirms = asked.filter((entry) => entry.confirm === true);
    assert.equal(confirms.length, 2);
  });

  it('asks for the traveler rather than guessing when a seat needs one', async () => {
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: "Flights needs the traveler's full name as on their ID.", conversation_id: 'conv_g', cart: null, carts: [] };
    await assert.rejects(
      one.quote(quoteRequest('opencommerce:p_flight_1@Airline', 1), context),
      /quote it with the traveler/,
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
      (error: Error & { details?: Record<string, unknown> }) => {
        assert.match(error.message, /I could not find that at any store\./);
        assert.equal(error.details?.say_this, error.message);
        return true;
      },
    );
  });

  it('starts a search as its own purchase, so an earlier cart cannot block it', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = { status: 'needs_input', reply: 'Here are hotels.', conversation_id: 'conv_hotel', catalog: CATALOG, cart: null, carts: [] };
    await one.search({ query: 'a hotel in Lagos for 2 nights', limit: 5 }, context);
    const first = asked[0];
    const second = asked[1];
    assert.equal(first?.new_order, true);
    assert.equal(second?.new_order, true);
    assert.equal(second?.conversation_id, undefined);
    assert.equal(second?.resume, undefined);
    assert.notEqual(second?.thread_id, first?.thread_id);
    assert.match(String(second?.thread_id), /^bailey-shopper-1-/);
  });

  it('says a sold-out time as its own finding and offers another', async () => {
    asked = [];
    const one = adapter();
    await shelf(one);
    answer = {
      status: 'needs_input',
      reply: 'The 6:30am Air Peace flight is sold out.',
      conversation_id: 'conv_1',
      cart: null,
      carts: [],
    };
    await assert.rejects(
      one.quote(quoteRequest('opencommerce:p_flight_1@Airline', 1), context),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'merchant_unsupported');
        assert.match(error.message, /6:30am Air Peace flight is sold out/);
        assert.match(error.message, /another time/);
        assert.equal(error.details?.say_this, error.message);
        return true;
      },
    );
  });
});
