/**
 * The UCP client, against a store that speaks the protocol.
 *
 * A fixture server stands in for the storefront so the tests cover the parts
 * that actually break: profile discovery, both JSON and server-sent-event
 * answers, the error envelope, and a timeout that must not be mistaken for a
 * definite answer.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { discoverUcp, minorToAmount, readTotals, UcpMerchant } from '../src/merchants/ucp/client.ts';
import { CommerceError } from '../src/core/errors.ts';

const AGENT = 'https://bailey.example/.well-known/agent.json';

interface Fixture {
  readonly origin: string;
  readonly close: () => Promise<void>;
  readonly calls: { name: string; args: Record<string, unknown> }[];
}

async function fixture(
  options: {
    profile?: unknown;
    profileStatus?: number;
    sse?: boolean;
    rpc?: (method: string, params: Record<string, unknown>) => unknown;
  } = {},
): Promise<{ server: Server; origin: string; calls: Fixture['calls'] }> {
  const calls: Fixture['calls'] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/.well-known/ucp') {
      const status = options.profileStatus ?? 200;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(options.profile ?? { ucp: { version: '2026-08-25', services: { 'dev.ucp.shopping': [{ endpoint: '/api/ucp/mcp' }] }, capabilities: { 'dev.ucp.shopping.checkout': [] } } }));
      return;
    }
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const rpc = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> };
      if (rpc.method === 'tools/call') calls.push({ name: String(rpc.params.name), args: rpc.params.arguments as Record<string, unknown> });
      const answer = options.rpc
        ? options.rpc(rpc.method, rpc.params)
        : rpc.method === 'tools/list'
          ? { jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'search_catalog', description: 'Search' }, { name: 'create_checkout', description: 'Checkout' }] } }
          : { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, method: rpc.method }) }] } };
      if (options.sse) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, origin, calls };
}

async function withFixture<T>(options: Parameters<typeof fixture>[0], run: (store: { origin: string; calls: Fixture['calls'] }) => Promise<T>): Promise<T> {
  const { server, origin, calls } = await fixture(options);
  try {
    return await run({ origin, calls });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('finding a store that speaks UCP', () => {
  it('reads the profile and resolves the endpoint against the store', async () => {
    await withFixture({}, async ({ origin }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      assert.equal(profile.version, '2026-08-25');
      assert.equal(profile.endpoint, `${origin}/api/ucp/mcp`);
      assert.ok(profile.capabilities.includes('dev.ucp.shopping.checkout'));
    });
  });

  it('answers null for a store that publishes nothing, because that is not a failure', async () => {
    await withFixture({ profileStatus: 404 }, async ({ origin }) => {
      assert.equal(await discoverUcp(origin), null);
    });
  });

  it('calls a UCP endpoint with no endpoint a broken profile, not an unsupported store', async () => {
    await withFixture({ profile: { ucp: { version: '2026-08-25' } } }, async ({ origin }) => {
      await assert.rejects(() => discoverUcp(origin), /no endpoint/);
    });
  });

  it('refuses an address that is not a store', async () => {
    await assert.rejects(() => discoverUcp('not a url'), /not a store address/);
  });
});

describe('talking to a UCP store', () => {
  it('lists tools', async () => {
    await withFixture({}, async ({ origin }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT });
      const tools = await store.tools();
      assert.deepEqual(tools.map((tool) => tool.name), ['search_catalog', 'create_checkout']);
    });
  });

  it('reads a plain JSON answer and an event-stream answer the same way', async () => {
    for (const sse of [false, true]) {
      await withFixture({ sse }, async ({ origin }) => {
        const profile = await discoverUcp(origin);
        assert.ok(profile);
        const store = new UcpMerchant({ profile, agentProfile: AGENT });
        assert.deepEqual(await store.search('milk'), { ok: true, method: 'tools/call' });
      });
    }
  });

  it('sends the agent profile on every call, so the store knows who asked', async () => {
    await withFixture({}, async ({ origin, calls }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT });
      await store.search('milk', { country: 'NG', currency: 'NGN' });
      assert.equal(calls.length, 1);
      const meta = (calls[0]?.args.meta ?? {}) as { 'ucp-agent'?: { profile?: string } };
      assert.equal(meta['ucp-agent']?.profile, AGENT);
      const catalog = (calls[0]?.args.catalog ?? {}) as { query?: string; context?: { address_country?: string } };
      assert.equal(catalog.query, 'milk');
      assert.equal(catalog.context?.address_country, 'NG');
    });
  });

  it('turns a JSON-RPC error into a refusal that names the store', async () => {
    await withFixture({ rpc: (method, params) => ({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `${method} is not available here` } }) }, async ({ origin }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT });
      await assert.rejects(() => store.search('milk'), /not available here/);
    });
  });

  it('turns a tool-level failure into a store error with the store’s own words', async () => {
    await withFixture({ rpc: () => ({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'no such product' }] } }) }, async ({ origin }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT });
      await assert.rejects(() => store.product('nope'), /no such product/);
    });
  });

  it('asks for a checkout with the lines themselves, and reads the totals by name', async () => {
    await withFixture(
      {
        rpc: () => ({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              id: 'checkout-1',
              status: 'incomplete',
              currency: 'NGN',
              totals: [
                { type: 'subtotal', amount: 1_220_000 },
                { type: 'delivery', amount: 150_000 },
                { type: 'total', amount: 1_370_000 },
              ],
              messages: [{ code: 'delivery_address_required', content: 'A destination address is required.', severity: 'recoverable' }],
            },
          },
        }),
      },
      async ({ origin, calls }) => {
        const profile = await discoverUcp(origin);
        assert.ok(profile);
        const store = new UcpMerchant({ profile, agentProfile: AGENT });
        const checkout = await store.checkout({ items: [{ id: 'variant-1', quantity: 2 }], email: 'shopper@gmail.com' });
        const sent = (calls[0]?.args.checkout ?? {}) as { line_items?: { item?: { id?: string }; quantity?: number }[]; buyer?: { email?: string }; cart_id?: string };
        assert.deepEqual(sent.line_items, [{ item: { id: 'variant-1' }, quantity: 2 }]);
        assert.equal(sent.buyer?.email, 'shopper@gmail.com');
        assert.equal(sent.cart_id, undefined, 'a store wants the lines, not a cart id');
        assert.equal(checkout.totals?.subtotal?.amount, 1_220_000);
        assert.equal(checkout.totals?.delivery?.amount, 150_000);
        assert.equal(checkout.messages?.[0]?.code, 'delivery_address_required');
      },
    );
  });

  it('sends the caller’s idempotency key on a completion, not one of its own', async () => {
    await withFixture({}, async ({ origin, calls }) => {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT });
      await store.complete('checkout-1', 'attempt-42');
      const meta = (calls[0]?.args.meta ?? {}) as Record<string, unknown>;
      assert.equal(meta['idempotency-key'], 'attempt-42');
      assert.equal((meta['ucp-agent'] as { profile?: string }).profile, AGENT);
    });
  });

  it('says an unanswered call is unknown, not failed, so a retry cannot double-buy', async () => {
    const server = createServer((request, response) => {
      const url = request.url ?? '/';
      if (url === '/.well-known/ucp') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ucp: { version: '2026-08-25', services: [{ endpoint: '/api/ucp/mcp' }] } }));
        return;
      }
      // Never answer: the caller must stop rather than guess.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const profile = await discoverUcp(origin);
      assert.ok(profile);
      const store = new UcpMerchant({ profile, agentProfile: AGENT, timeoutMs: 150 });
      await assert.rejects(
        () => store.complete('checkout-1', 'attempt-42'),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('reading totals', () => {
  it('turns the store’s list of typed lines into a record', () => {
    const totals = readTotals([
      { type: 'subtotal', amount: 1_220_000, currency: 'NGN' },
      { type: 'total', amount: 1_220_000, currency: 'NGN' },
    ]);
    assert.deepEqual(totals, {
      subtotal: { amount: 1_220_000, currency: 'NGN' },
      total: { amount: 1_220_000, currency: 'NGN' },
    });
  });

  it('accepts a record when a store sends one, and nothing when it sends neither', () => {
    assert.deepEqual(readTotals({ total: { amount: 5, currency: 'NGN' } }), { total: { amount: 5, currency: 'NGN' } });
    assert.deepEqual(readTotals(null), {});
    assert.deepEqual(readTotals(undefined), {});
  });
});

describe('prices in minor units', () => {
  it('reads kobo and cents as an amount the money helpers accept', () => {
    assert.equal(minorToAmount({ amount: 250000, currency: 'NGN' }), '2500.00');
    assert.equal(minorToAmount({ amount: 5, currency: 'NGN' }), '0.05');
    assert.equal(minorToAmount({ amount: 0, currency: 'NGN' }), '0.00');
  });

  it('refuses a price that is not a positive integer', () => {
    assert.throws(() => minorToAmount({ amount: -1, currency: 'NGN' }), /positive/);
  });
});
