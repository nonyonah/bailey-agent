import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import {
  CHOWDECK_SANDBOX,
  authorizationUrl,
  clientMetadataDocument,
  discover,
  exchangeCode,
  pkce,
  refreshTokens,
} from '../src/merchants/chowdeck/oauth.ts';
import { ChowdeckMcpClient } from '../src/merchants/chowdeck/client.ts';

let server: Server;
let base: string;

/** What the fake server was asked, so the requests themselves can be asserted. */
const seen: Array<{ path: string; method: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];

function json(response: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      seen.push({ path, method: request.method ?? 'GET', headers: request.headers, body });

      if (path === '/.well-known/oauth-protected-resource/mcp') {
        return json(response, 200, {
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['catalog:read', 'cart:write', 'checkout:write'],
        });
      }
      if (path === '/.well-known/oauth-authorization-server') {
        return json(response, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          scopes_supported: ['catalog:read', 'cart:write', 'checkout:write', 'orders:read'],
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (path === '/token') {
        const form = new URLSearchParams(body);
        if (form.get('grant_type') === 'authorization_code') {
          if (form.get('code') !== 'code-1' || form.get('code_verifier') !== 'verifier-1') {
            return json(response, 400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
          }
          return json(response, 200, {
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
            scope: 'catalog:read cart:write',
          });
        }
        if (form.get('grant_type') === 'refresh_token') {
          if (form.get('refresh_token') !== 'refresh-1') {
            return json(response, 400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
          }
          return json(response, 200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
        }
        return json(response, 400, { error: 'unsupported_grant_type' });
      }
      if (path === '/mcp') {
        if (request.headers.authorization !== 'Bearer access-1' && request.headers.authorization !== 'Bearer access-2') {
          response.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          });
          return response.end(JSON.stringify({ error: 'invalid_token' }));
        }
        if (request.method === 'DELETE') {
          response.writeHead(204);
          return response.end();
        }
        const message = JSON.parse(body) as { id?: number; method?: string; params?: { name?: string } };
        if (message.method === 'initialize') {
          return json(response, 200, {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'chowdeck-sandbox', version: '0.1' },
            },
          }, { 'mcp-session-id': 'sess_1' });
        }
        if (message.method === 'notifications/initialized') {
          response.writeHead(202);
          return response.end();
        }
        if (message.method === 'tools/list') {
          return json(response, 200, {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                { name: 'search_restaurants', description: 'Find restaurants', inputSchema: { type: 'object' } },
                { name: 'confirm_checkout', description: 'Place the order', inputSchema: { type: 'object' } },
              ],
            },
          });
        }
        if (message.method === 'tools/call' && message.params?.name === 'search_restaurants') {
          // An event stream, which is the transport's other shape.
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: '{"vendors":[{"id":7}]}' }] },
          })}\n\n`);
          return response.end();
        }
        if (message.method === 'tools/call' && message.params?.name === 'confirm_checkout') {
          return json(response, 200, {
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: 'spending policy refuses this amount' }], isError: true },
          });
        }
        return json(response, 200, {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'method not found' },
        });
      }
      response.writeHead(404);
      response.end('not found');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Chowdeck server did not start');
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('chowdeck oauth', async () => {
  it('discovers both metadata documents from the environment', async () => {
    const found = await discover({ resource: `${base}/mcp`, issuer: base });
    assert.equal(found.resource.resource, `${base}/mcp`);
    assert.deepEqual(found.resource.authorization_servers, [base]);
    assert.equal(found.server.authorization_endpoint, `${base}/authorize`);
    assert.equal(found.server.token_endpoint, `${base}/token`);
    assert.deepEqual(found.server.code_challenge_methods_supported, ['S256']);
  });

  it('refuses an issuer that advertises no S256', async () => {
    const noS256 = createServer((request, response) => {
      if ((request.url ?? '').includes('protected-resource')) {
        return json(response, 200, { resource: 'x', authorization_servers: ['y'] });
      }
      return json(response, 200, { issuer: 'y', authorization_endpoint: 'https://y/a', token_endpoint: 'https://y/t', code_challenge_methods_supported: ['plain'] });
    });
    await new Promise<void>((resolve) => noS256.listen(0, '127.0.0.1', resolve));
    const address = noS256.address();
    const origin = typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : '';
    try {
      await assert.rejects(discover({ resource: 'x', issuer: origin }), /no S256 PKCE/);
    } finally {
      await new Promise<void>((resolve) => noS256.close(() => resolve()));
    }
  });

  it('builds a PKCE challenge and an authorization url carrying the resource', async () => {
    const proof = pkce();
    assert.match(proof.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(proof.challenge, /^[A-Za-z0-9_-]{43}$/);
    const url = new URL(authorizationUrl({
      server: { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` },
      resource: `${base}/mcp`,
      clientId: 'https://commerce.example/oauth/client-metadata.json',
      redirectUri: 'https://commerce.example/oauth/callback',
      scopes: ['catalog:read', 'cart:write'],
      pkce: proof,
      state: 'state-1',
    }));
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('resource'), `${base}/mcp`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), proof.challenge);
    assert.equal(url.searchParams.get('scope'), 'catalog:read cart:write');
    assert.equal(url.searchParams.get('state'), 'state-1');
  });

  it('exchanges a code, then rotates the refresh token', async () => {
    const server_ = { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` };
    const tokens = await exchangeCode({
      server: server_,
      resource: `${base}/mcp`,
      clientId: 'client-1',
      redirectUri: 'https://commerce.example/oauth/callback',
      code: 'code-1',
      verifier: 'verifier-1',
      now: () => 1_000,
    });
    assert.equal(tokens.accessToken, 'access-1');
    assert.equal(tokens.refreshToken, 'refresh-1');
    assert.equal(tokens.expiresAt, 1_000 + 3_600_000);
    assert.equal(tokens.scope, 'catalog:read cart:write');

    const exchange = seen.find((entry) => entry.path === '/token' && entry.body.includes('authorization_code'));
    assert.ok(exchange?.body.includes('code_verifier=verifier-1'));
    assert.ok(exchange?.body.includes(`resource=${encodeURIComponent(`${base}/mcp`)}`));

    const refreshed = await refreshTokens({
      server: server_,
      resource: `${base}/mcp`,
      clientId: 'client-1',
      refreshToken: 'refresh-1',
      now: () => 2_000,
    });
    assert.equal(refreshed.accessToken, 'access-2');
    assert.equal(refreshed.refreshToken, 'refresh-2');

    await assert.rejects(
      refreshTokens({ server: server_, resource: `${base}/mcp`, clientId: 'client-1', refreshToken: 'stale' }),
      /unknown refresh token/,
    );
  });

  it('describes itself as a public client with no secret', async () => {
    const document = clientMetadataDocument({
      clientId: 'https://commerce.example/oauth/client-metadata.json',
      clientName: 'Bailey',
      redirectUris: ['https://commerce.example/oauth/callback'],
    });
    assert.equal(document.token_endpoint_auth_method, 'none');
    assert.deepEqual(document.grant_types, ['authorization_code', 'refresh_token']);
    assert.deepEqual(document.redirect_uris, ['https://commerce.example/oauth/callback']);
  });

  it('names the sandbox and production endpoints the docs give', async () => {
    assert.equal(CHOWDECK_SANDBOX.resource, 'https://console-api.chowdeck.com/mcp');
    assert.equal(CHOWDECK_SANDBOX.issuer, 'https://console-api.chowdeck.com');
  });
});

describe('chowdeck mcp client', async () => {
  it('initializes with a session, lists tools, and reads an event-stream answer', async () => {
    const client = new ChowdeckMcpClient({ endpoint: `${base}/mcp`, accessToken: 'access-1' });
    const started = await client.initialize();
    assert.equal(started.protocolVersion, '2025-06-18');
    assert.equal(started.serverInfo.name, 'chowdeck-sandbox');
    assert.equal(client.sessionId, 'sess_1');

    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['search_restaurants', 'confirm_checkout']);

    const result = await client.callTool('search_restaurants', { query: 'rice', address_id: 101 });
    assert.equal(result.isError, false);
    assert.match(result.content[0]?.text ?? '', /"vendors"/);

    // The session id is echoed on every later request, as the transport requires.
    const calls = seen.filter((entry) => entry.path === '/mcp' && entry.method === 'POST');
    assert.equal(calls[0]?.headers['mcp-session-id'], undefined);
    assert.equal(calls[1]?.headers['mcp-session-id'], 'sess_1');
    assert.equal(calls[2]?.headers['mcp-session-id'], 'sess_1');

    await client.close();
    assert.equal(client.sessionId, null);
    const released = seen.filter((entry) => entry.path === '/mcp' && entry.method === 'DELETE');
    assert.equal(released.length, 1);
  });

  it('refuses a tool error instead of returning it as data', async () => {
    const client = new ChowdeckMcpClient({ endpoint: `${base}/mcp`, accessToken: 'access-1' });
    await assert.rejects(
      client.callTool('confirm_checkout', { cart_id: 1 }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'merchant_unsupported');
        assert.match(error.message, /spending policy refuses this amount/);
        return true;
      },
    );
  });

  it('names a refused token plainly, and reads a refreshed one per request', async () => {
    const refused = new ChowdeckMcpClient({ endpoint: `${base}/mcp`, accessToken: 'stale' });
    await assert.rejects(refused.initialize(), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'unauthorized');
      return true;
    });

    let current = 'stale';
    const client = new ChowdeckMcpClient({
      endpoint: `${base}/mcp`,
      accessToken: async () => {
        const value = current;
        current = 'access-2';
        return value;
      },
    });
    // The first request uses the stale token and is refused; a caller that refreshes
    // and retries gets through, which is what the token callback exists for.
    await assert.rejects(client.initialize(), /authorize again/);
    const started = await client.initialize();
    assert.equal(started.protocolVersion, '2025-06-18');
  });
});
