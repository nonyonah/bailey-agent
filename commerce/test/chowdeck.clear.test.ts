import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { ChowdeckAdapter } from '../src/merchants/chowdeck/adapter.ts';

let server: Server;
let endpoint: string;
let cartArgs: Record<string, unknown> | null = null;
const context = { userId: 'clear-user', city: 'Lagos', device: 'desktop' as const };

function tool(result: unknown) {
  return { result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
}

describe('clearing a Chowdeck cart', async () => {
  it('sends every line back at zero, which is how the store removes it', async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        if (request.method === 'DELETE') { response.writeHead(204); return response.end(); }
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        const send = (body: unknown) => { response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's' }); response.end(JSON.stringify(body)); };
        if (message.method === 'initialize') return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'f', version: '1' } } });
        if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end(); }
        const reply = (result: unknown) => send({ jsonrpc: '2.0', id: message.id, ...tool(result) });
        if (message.params?.name === 'get_cart') {
          return reply({ status: 'success', data: { id: 1, vendor_id: 160308, currency: 'NGN', total_price: 900000, cart_items: [{ item_id: 4603940, quantity: 2, price_per_quantity: 450000 }] } });
        }
        if (message.params?.name === 'update_cart') {
          cartArgs = (message.params?.arguments ?? null) as Record<string, unknown> | null;
          return reply({ status: 'success', message: 'ok', code: 200 });
        }
        return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server');
    endpoint = `http://127.0.0.1:${address.port}/mcp`;
    const adapter = new ChowdeckAdapter({ endpoint, tokens: async () => ({ accessToken: 'a' }) as never, mcp: true });
    const cleared = await adapter.clearCart(context, 160308);
    assert.equal(cleared.cleared, 1);
    assert.deepEqual((cartArgs as Record<string, unknown> | null)?.items, [{ item_id: 4603940, quantity: 0, type: 'menu' }]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
