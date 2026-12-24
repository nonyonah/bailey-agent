/**
 * opencommerce turns that outlive the call, and the shapes the live server
 * answers with.
 *
 * Agentcard's own budget for a turn is 110 seconds: a slower turn answers
 * `turn_continues` with no cart yet, and a message sent while one still runs is
 * refused with 409 turn_in_progress. Both are waited out by reading the
 * conversation, and a confirm is never sent a second time.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpencommerceClient, readAnswer } from '../src/merchants/opencommerce/client.ts';
import { OpencommerceAdapter } from '../src/merchants/opencommerce/adapter.ts';

let server: Server;
let base: string;
/** Every /buy body, so what was asked can be asserted. */
let asked: Array<Record<string, unknown>> = [];
/** Every conversation read, as `id?external_user_id`. */
let reads: string[] = [];
/** What the next /buy answers, in order. */
let buyScript: Array<{ status: number; body: unknown }> = [];
/** What /buy answers once the script is empty. */
let buyAnswer: { status: number; body: unknown } = { status: 200, body: {} };
/** What each conversation read answers, in order; the last one repeats. */
let conversationScript: Record<string, Array<Record<string, unknown>>> = {};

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
      if (url.pathname === '/api/v2/oauth/token') return send(200, { access_token: 'tok_1', expires_in: 3600 });
      if (url.pathname === '/buy') {
        asked.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        const next = buyScript.length > 0 ? (buyScript.shift() as { status: number; body: unknown }) : buyAnswer;
        return send(next.status, next.body);
      }
      const conversation = /^\/buy\/conversations\/([^/]+)$/.exec(url.pathname);
      if (conversation) {
        const id = decodeURIComponent(conversation[1] as string);
        reads.push(`${id}?${url.searchParams.get('external_user_id') ?? ''}`);
        const script = conversationScript[id] ?? [];
        const next = script.length > 1 ? (script.shift() as Record<string, unknown>) : (script[0] ?? { conversation_id: id, turn_in_progress: false });
        return send(200, next);
      }
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A client whose clock only moves when it waits, so a poll costs nothing. */
function client(extra: Record<string, unknown> = {}) {
  let clock = 1_000_000;
  return new OpencommerceClient({
    clientId: 'id',
    clientSecret: 'secret',
    baseUrl: base,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    pollMs: 5_000,
    turnWaitMs: 60_000,
    ...extra,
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

describe('the shapes the live server answers with', () => {
  it('reads food delivery stores stated as one object of items', () => {
    const answer = readAnswer({
      status: 'needs_input',
      reply: 'Which one?',
      stores: {
        merchant: 'doordash',
        merchant_name: 'DoorDash',
        items: [
          {
            id: '29948473',
            name: 'Taco Bell',
            store_page_url: 'https://www.doordash.com/store/29948473/',
            eta_minutes: 22,
            image_url: 'https://img.example/tb.png',
            neighborhood: 'Downtown Los Angeles',
            street: 'W 7th St',
          },
          { id: '29948474', name: 'Chipotle', store_page_url: null },
        ],
      },
    });
    assert.deepEqual(answer.stores, [
      { store_id: '29948473', name: 'Taco Bell', url: 'https://www.doordash.com/store/29948473/' },
      { store_id: '29948474', name: 'Chipotle' },
    ]);
  });

  it('reads no stores when the answer states null, and the documented list still works', () => {
    assert.deepEqual(readAnswer({ status: 'needs_input', stores: null }).stores, []);
    assert.deepEqual(
      readAnswer({ status: 'needs_input', stores: [{ store_id: 's1', name: 'Shop', url: 'https://shop.example' }] }).stores,
      [{ store_id: 's1', name: 'Shop', url: 'https://shop.example' }],
    );
  });

  it('reads a list stated as one object of items wherever the answer carries one', () => {
    const answer = readAnswer({
      status: 'needs_input',
      reply: 'Here is one.',
      catalog: { items: { items: CATALOG.items } },
      carts: { items: [CART] },
      links: { items: [{ kind: 'approval', url: 'https://vault.agentcard.sh/approve/coa_1' }] },
    });
    assert.equal(answer.products.length, 2);
    assert.equal(answer.carts.length, 1);
    assert.equal(answer.links[0]?.url, 'https://vault.agentcard.sh/approve/coa_1');
  });
});

describe('a turn that outlives the call', () => {
  it('waits for the turn and reads the cart from the conversation', async () => {
    asked = [];
    reads = [];
    buyScript = [];
    conversationScript = {
      conv_1: [
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: true },
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: false, carts: [CART], latest_reply: { text: 'Added to your cart.' } },
      ],
    };
    buyAnswer = {
      status: 200,
      body: { status: 'needs_input', reply: 'One sec.', conversation_id: 'conv_1', turn_continues: true, error_code: 'turn_timeout', carts: [] },
    };
    const answer = await client().buy({ ask: 'the first one, quantity 2', shopperId: 'shopper-1', threadId: 'bailey-1' });
    assert.equal(asked.length, 1, 'the message is never sent twice');
    assert.equal(reads.length, 2);
    assert.equal(reads[0], 'conv_1?shopper-1');
    assert.equal(answer.carts.length, 1);
    assert.equal(answer.carts[0]?.totalCents, 2048);
    assert.equal(answer.reply, 'Added to your cart.');
    assert.equal(answer.turn_continues, false);
  });

  it('waits out a running turn and sends the message once more', async () => {
    asked = [];
    reads = [];
    buyScript = [
      { status: 409, body: { error: 'A turn is already running on this conversation.', code: 'turn_in_progress', conversation_id: 'conv_1' } },
      { status: 200, body: { status: 'needs_input', reply: 'Here are two.', conversation_id: 'conv_1', catalog: CATALOG, carts: [] } },
    ];
    conversationScript = {
      conv_1: [
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: true },
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: false },
      ],
    };
    const answer = await client().buy({ ask: 'AA batteries', shopperId: 'shopper-1', threadId: 'bailey-1' });
    assert.equal(asked.length, 2);
    assert.equal(asked[1]?.ask, 'AA batteries');
    assert.equal(answer.products.length, 2);
  });

  it('never sends a confirm again: it reads what the running turn did', async () => {
    asked = [];
    reads = [];
    buyScript = [
      { status: 409, body: { error: 'A turn is already running on this conversation.', code: 'turn_in_progress', conversation_id: 'conv_1' } },
    ];
    conversationScript = {
      conv_1: [
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: true },
        {
          conversation_id: 'conv_1',
          status: 'open',
          turn_in_progress: false,
          orders: [{ order_id: 'ord_9', merchant: 'retail', merchant_name: 'Amazon', status: 'placed' }],
          carts: [CART],
        },
      ],
    };
    const answer = await client().buy({
      ask: 'yes, place the order',
      shopperId: 'shopper-1',
      threadId: 'bailey-1',
      confirm: true,
      conversationId: 'conv_1',
    });
    assert.equal(asked.length, 1, 'the confirm is sent once');
    assert.equal(answer.order_id, 'ord_9');
    assert.equal(answer.status, 'order_placed');
  });

  it('reads the approval link a finished confirm left in the conversation', async () => {
    asked = [];
    reads = [];
    buyScript = [];
    conversationScript = {
      conv_1: [
        {
          conversation_id: 'conv_1',
          status: 'open',
          turn_in_progress: false,
          carts: [CART],
          last_checkout: { status: 'approval_sent', approval_url: 'https://vault.agentcard.sh/approve/coa_1', decline_code: null },
        },
      ],
    };
    buyAnswer = {
      status: 200,
      body: { status: 'needs_input', reply: 'One sec.', conversation_id: 'conv_1', turn_continues: true, carts: [] },
    };
    const answer = await client().buy({ ask: 'yes, place the order', shopperId: 'shopper-1', threadId: 'bailey-1', confirm: true });
    assert.equal(answer.links[0]?.kind, 'approval');
    assert.equal(answer.links[0]?.url, 'https://vault.agentcard.sh/approve/coa_1');
    assert.equal(answer.next_action, 'approve');
  });

  it('reads what the agent already said when the turn is still running', async () => {
    asked = [];
    reads = [];
    buyScript = [];
    conversationScript = {
      conv_1: [{
        conversation_id: 'conv_1',
        status: 'open',
        turn_in_progress: true,
        latest_reply: { text: 'The 6:30am flight is sold out. The 9:15am still has seats.' },
      }],
    };
    buyAnswer = {
      status: 200,
      body: { status: 'needs_input', reply: 'One sec.', conversation_id: 'conv_1', turn_continues: true, carts: [] },
    };
    const answer = await client().buy({ ask: 'the 6:30am', shopperId: 'shopper-1', threadId: 'bailey-1' });
    assert.match(answer.reply, /sold out/);
    assert.match(answer.reply, /9:15am/);
  });

  it('gives up as store_unavailable when the turn never finishes', async () => {
    asked = [];
    reads = [];
    buyScript = [];
    conversationScript = { conv_1: [{ conversation_id: 'conv_1', status: 'open', turn_in_progress: true }] };
    buyAnswer = {
      status: 200,
      body: { status: 'needs_input', reply: 'One sec.', conversation_id: 'conv_1', turn_continues: true, carts: [] },
    };
    await assert.rejects(
      () => client().buy({ ask: 'AA batteries', shopperId: 'shopper-1', threadId: 'bailey-1' }),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'store_unavailable');
        assert.equal(error.details?.conversation_id, 'conv_1');
        return true;
      },
    );
    assert.equal(reads.length, 13, 'read every five seconds for a minute');
  });
});

describe('the adapter over a slow turn', () => {
  it('quotes the cart the conversation holds once the pick finishes', async () => {
    asked = [];
    reads = [];
    buyScript = [];
    conversationScript = {};
    const one = new OpencommerceAdapter({ client: client() });
    buyAnswer = { status: 200, body: { status: 'needs_input', reply: 'Here are two.', conversation_id: 'conv_1', catalog: CATALOG, carts: [] } };
    await one.search({ query: 'AA batteries', limit: 10 }, context);
    buyAnswer = {
      status: 200,
      body: { status: 'needs_input', reply: 'One sec.', conversation_id: 'conv_1', turn_continues: true, carts: [] },
    };
    conversationScript = {
      conv_1: [
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: true },
        { conversation_id: 'conv_1', status: 'open', turn_in_progress: false, carts: [CART], latest_reply: { text: 'Added.' } },
      ],
    };
    const terms = await one.quote(quoteRequest(), context);
    assert.equal(terms.title, 'Amazon Basics 20-Pack AA Alkaline Batteries');
    assert.deepEqual(terms.total, { currency: 'USD', units: 2048 });
    assert.equal(asked.length, 2);
  });
});
