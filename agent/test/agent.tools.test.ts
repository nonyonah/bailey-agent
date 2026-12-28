import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CommerceClient } from '../../commerce/src/sdk/client.ts';
import { MCP_TOOLS } from '../../commerce/src/mcp/server.ts';
import { createToolbox, toolDefinitions } from '../src/agent/tools.ts';

interface Captured {
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

async function fakeCommerce(): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
      requests.push({ path: req.url ?? '', body: raw === '' ? null : (JSON.parse(raw) as Record<string, unknown>) });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const url = req.url ?? '';
      if (url === '/v1/search') {
        return send(200, {
          cached: false,
          items: [
            {
              id: 'chowdeck:1',
              merchant: 'chowdeck',
              title: 'AA batteries, 2-pack',
              price: { amount: '2100.00', currency: 'NGN' },
              image: '',
              url: 'https://chowdeck.test/item/1',
            },
          ],
        });
      }
      if (url === '/v1/quote') {
        return send(200, {
          quote_id: 'qte_1',
          merchant: 'chowdeck',
          title: 'AA batteries, 2-pack',
          quantity: 2,
          unit_price: { amount: '2100.00', currency: 'NGN' },
          subtotal: { amount: '4200.00', currency: 'NGN' },
          fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
          delivery: 'Lekki',
          total: { amount: '4200.00', currency: 'NGN' },
          payment_method: 'wallet',
          mode: 'handoff',
          paying: 'From your Chowdeck wallet',
          say_this: 'It is ₦4,200 from Chowdeck — go ahead?',
        });
      }
      if (url === '/v1/orders') {
        return send(201, {
          order_id: 'ord_1',
          status: 'awaiting_approval',
          merchant: 'chowdeck',
          title: 'AA batteries, 2-pack',
          quantity: 2,
          total: { amount: '4200.00', currency: 'NGN' },
          approval_required: true,
          approved: false,
          receipt: null,
          updated_at: '2026-12-23T13:00:00.000Z',
          approval_url: 'https://review.bailey.test/approve?order=ord_1&sig=abc',
          next_step: 'Send this approval link to the person.',
        });
      }
      if (url.startsWith('/v1/vault/card')) {
        return send(200, {
          linked: true,
          user_id: 'usr_1',
          page_url: 'https://vault.bailey.test/page',
          page_expires_at: null,
          limits_url: 'https://bailey.test/limits',
          limits_expires_at: '2026-12-23T14:00:00.000Z',
        });
      }
      return send(404, { error: 'not_found', message: 'no such route' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('the commerce tools the model sees', () => {
  it('publishes exactly the door’s tools, in the door’s words, with no user_ref in any schema', () => {
    const definitions = toolDefinitions();
    assert.deepEqual(definitions.map((tool) => tool.function.name), MCP_TOOLS.map((tool) => tool.name));
    assert.equal(definitions.length, MCP_TOOLS.length);
    assert.ok(definitions.length >= 29);
    for (const tool of definitions) {
      assert.ok(tool.function.description.length > 20, `${tool.function.name} has a description`);
      assert.equal(tool.function.parameters.type, 'object');
      const text = JSON.stringify(tool.function.parameters);
      assert.equal(text.includes('user_ref'), false, `${tool.function.name} must not offer user_ref`);
    }
    const buy = definitions.find((tool) => tool.function.name === 'buy');
    assert.ok(buy !== undefined);
    const properties = buy.function.parameters.properties as Record<string, unknown>;
    assert.ok('traveler' in properties);
    assert.ok('delivery' in properties);
  });

  it('binds every call to the person in the chat, whatever user_ref the model passes', async () => {
    const api = await fakeCommerce();
    try {
      const client = new CommerceClient({ baseUrl: api.url, apiKey: 'x'.repeat(24), client: 'bailey' });
      const toolbox = createToolbox({ client, userRef: 'user_person' });
      const result = await toolbox.run('search', { query: 'AA batteries', user_ref: 'user_someone_else' });
      const quote = JSON.parse(result.content) as { items: Array<{ title: string }>; next_step: string };
      assert.equal(quote.items[0]?.title, 'AA batteries, 2-pack');
      assert.match(quote.next_step, /numbered list/);
      const searchCall = api.requests.find((request) => request.path === '/v1/search');
      assert.equal(searchCall?.body?.user_ref, 'user_person');
    } finally {
      await api.close();
    }
  });

  it('lifts a buy’s approval link out before the model reads it', async () => {
    const api = await fakeCommerce();
    try {
      const client = new CommerceClient({ baseUrl: api.url, apiKey: 'x'.repeat(24), client: 'bailey' });
      const toolbox = createToolbox({ client, userRef: 'user_person' });
      const result = await toolbox.run('buy', {
        item_id: 'chowdeck:1',
        delivery: { latitude: 6.5244, longitude: 3.3792 },
        max_spend: { amount: '4200.00', currency: 'NGN' },
        idempotency_key: 'k-1',
        quantity: 2,
      });
      assert.deepEqual(result.links, [{ field: 'approval_url', url: 'https://review.bailey.test/approve?order=ord_1&sig=abc' }]);
      assert.equal(result.content.includes('review.bailey.test'), false);
      const seen = JSON.parse(result.content) as Record<string, unknown>;
      assert.equal(seen.link_sent, true);
      assert.equal(seen.order_id, 'ord_1');
      assert.match(String(seen.next_step), /approval link/);
      const orderCall = api.requests.find((request) => request.path === '/v1/orders');
      assert.equal(orderCall?.body?.user_ref, 'user_person');
    } finally {
      await api.close();
    }
  });

  it('lifts both links out of a vault_status answer', async () => {
    const api = await fakeCommerce();
    try {
      const client = new CommerceClient({ baseUrl: api.url, apiKey: 'x'.repeat(24), client: 'bailey' });
      const toolbox = createToolbox({ client, userRef: 'user_person' });
      const result = await toolbox.run('vault_status', {});
      assert.deepEqual(result.links, [
        { field: 'page_url', url: 'https://vault.bailey.test/page' },
        { field: 'limits_url', url: 'https://bailey.test/limits' },
      ]);
      const seen = JSON.parse(result.content) as Record<string, unknown>;
      assert.equal(seen.link_sent, true);
      assert.equal('page_url' in seen, false);
      assert.equal('limits_url' in seen, false);
      assert.equal(seen.linked, true);
    } finally {
      await api.close();
    }
  });

  it('tells the model what was wrong with its arguments instead of crashing', async () => {
    const api = await fakeCommerce();
    try {
      const client = new CommerceClient({ baseUrl: api.url, apiKey: 'x'.repeat(24), client: 'bailey' });
      const toolbox = createToolbox({ client, userRef: 'user_person' });
      const bad = await toolbox.run('search', { query: '' });
      const parsed = JSON.parse(bad.content) as { error: string; issues: Array<{ path: string }> };
      assert.equal(parsed.error, 'invalid_input');
      assert.equal(parsed.issues[0]?.path, 'query');
      const unknown = await toolbox.run('no_such_tool', {});
      assert.match(unknown.content, /there is no tool named no_such_tool/);
    } finally {
      await api.close();
    }
  });

  it('passes a tool refusal through in the API’s own words', async () => {
    const api = await fakeCommerce();
    try {
      const client = new CommerceClient({ baseUrl: api.url, apiKey: 'x'.repeat(24), client: 'bailey' });
      const toolbox = createToolbox({ client, userRef: 'user_person' });
      const result = await toolbox.run('status', { order_id: 'ord_missing' });
      const parsed = JSON.parse(result.content) as { error: string; message: string };
      assert.equal(parsed.error, 'not_found');
      assert.match(parsed.message, /Nothing matched/);
      assert.deepEqual(result.links, []);
    } finally {
      await api.close();
    }
  });
});
