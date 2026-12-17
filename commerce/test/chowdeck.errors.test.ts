/**
 * What a refusal reads like to a person.
 *
 * Chowdeck answers a refusal in three shapes: a failed status with a message and
 * sometimes a shortfall, a validation error naming an argument, and a bare string.
 * Each becomes one sentence someone can act on, and the raw answer stays in the
 * error's details so nothing is lost.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { ChowdeckMcpClient } from '../src/merchants/chowdeck/client.ts';

let server: Server;
let endpoint: string;

const replies: Record<string, { text: string; isError?: boolean }> = {
  shortfall: {
    text: '{"status":"failed","code":400,"message":"Insufficient funds in wallet","data":{"shortfall":582000,"currency":"NGN"}}',
  },
  validation: {
    text: 'MCP error -32602: Input validation error: Invalid arguments for tool create_cart: Too small: expected array to have >=1 items at items',
  },
  plain: { text: 'This vendor is closed right now.' },
};

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'DELETE') {
        response.writeHead(204);
        return response.end();
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      const send = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's', });
        response.end(JSON.stringify(body));
      };
      if (message.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202);
        return response.end();
      }
      const reply = replies[message.params?.name ?? 'plain'] ?? replies.plain ?? { text: 'failed', isError: true };
      return send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: reply.text }], isError: reply.isError ?? true },
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake server did not start');
  endpoint = `http://127.0.0.1:${address.port}/mcp`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function client() {
  return new ChowdeckMcpClient({ endpoint, accessToken: 'token' });
}

describe('chowdeck refusals', async () => {
  it('says how short the wallet is, in naira, and what to do about it', async () => {
    await assert.rejects(
      client().callTool('shortfall'),
      (error: Error & { code?: string; details?: { shortfall?: number } }) => {
        assert.equal(error.code, 'payment_failed');
        assert.match(error.message, /₦5,820 short/);
        assert.match(error.message, /Top it up/);
        assert.equal(error.details?.shortfall, 582_000);
        return true;
      },
    );
  });

  it('names the argument the server rejected instead of dumping the protocol', async () => {
    await assert.rejects(
      client().callTool('validation'),
      (error: Error & { message: string; details?: { tool?: string } }) => {
        assert.match(error.message, /rejected the request: Too small: expected array to have >=1 items at items/);
        assert.doesNotMatch(error.message, /MCP error/);
        assert.equal(error.details?.tool, 'validation');
        return true;
      },
    );
  });

  it('passes a plain refusal through as the sentence it is', async () => {
    await assert.rejects(
      client().callTool('plain'),
      (error: Error & { message: string }) => {
        assert.match(error.message, /Chowdeck could not do this: This vendor is closed right now\./);
        return true;
      },
    );
  });
});
