import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createMcpHttp } from '../src/mcp/http.ts';
import { createToolHandlers } from '../src/mcp/tools.ts';

/** A stand-in for Clerk's published keys, so a real signed token can be checked. */
async function jwksServer(): Promise<{ issuer: string; sign: (claims: Record<string, unknown>, options?: { expiresIn?: string; audience?: string }) => Promise<string>; close: () => Promise<void> }> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  let server: Server | null = null;
  await new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/jwks.json')) {
        const body = JSON.stringify({ keys: [jwk] });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server!.address() as AddressInfo).port;
  const issuer = `http://127.0.0.1:${port}`;
  return {
    issuer,
    async sign(claims, options = {}) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(issuer)
        .setSubject(String(claims.sub ?? 'user_test'))
        .setIssuedAt()
        .setExpirationTime(options.expiresIn ?? '10m')
        .setAudience(options.audience ?? 'http://127.0.0.1:9/mcp')
        .sign(privateKey);
    },
    close: () => new Promise((resolve) => server?.close(() => resolve())),
  };
}

async function serve(handler: ReturnType<typeof createMcpHttp>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    handler.handle(req, res).then((claimed) => {
      if (!claimed) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe('the remote MCP endpoint', async () => {
  it('publishes the metadata an OAuth client needs to find Clerk', async () => {
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl: 'http://127.0.0.1:9',
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const response = await fetch(`${endpoint.url}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(response.status, 200);
      const body = await response.json() as Record<string, unknown>;
      assert.equal(body.resource, 'https://mcp.bailey.test/mcp');
      assert.deepEqual(body.authorization_servers, [keys.issuer]);
      assert.deepEqual(body.bearer_methods_supported, ['header']);
      // The bare document is served too, which is where clients new to RFC 9728 look.
      const legacy = await fetch(`${endpoint.url}/.well-known/oauth-protected-resource`);
      assert.equal(legacy.status, 200);
    } finally {
      await endpoint.close();
      await keys.close();
    }
  });

  it('refuses an anonymous call in a way that starts the sign-in instead of dead-ending', async () => {
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl: 'http://127.0.0.1:9',
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const response = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/mcp\.bailey\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
    } finally {
      await endpoint.close();
      await keys.close();
    }
  });

  it('refuses a token that is not signed by the instance, or is for another audience', async () => {
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl: 'http://127.0.0.1:9',
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const wrongAudience = await keys.sign({}, { audience: 'https://somewhere.else/mcp' });
      const response = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${wrongAudience}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(response.status, 401);
      const garbage = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer not-a-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(garbage.status, 401);
    } finally {
      await endpoint.close();
      await keys.close();
    }
  });

  it('serves the tools to a signed-in person, without them naming themselves', async () => {
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl: 'http://127.0.0.1:9',
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const token = await keys.sign({ sub: 'user_abc' }, { audience: 'https://mcp.bailey.test/mcp' });
      const response = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'claude', version: '1' } },
        }),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /bailey-commerce/);
      // The instructions are what keep a model inside these tools; they say so even
      // when the person never names Bailey.
      assert.match(text, /even when they do not say/);
      assert.match(text, /repeat_grant_id/);
      const list = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(list.status, 200);
      const listing = await list.text();
      for (const tool of ['list_stocks', 'buy_stock', 'create_dca_plan', 'stock_portfolio', 'stock_wallets', 'repeat_grant']) {
        assert.ok(listing.includes(tool), `${tool} is served over HTTP`);
      }
    } finally {
      await endpoint.close();
      await keys.close();
    }
  });

  it('tells the model Solana is switched off when the deployment runs on Base alone', async () => {
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl: 'http://127.0.0.1:9',
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
      solanaEnabled: false,
    }));
    try {
      const token = await keys.sign({ sub: 'user_abc' }, { audience: 'https://mcp.bailey.test/mcp' });
      const response = await fetch(`${endpoint.url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'claude', version: '1' } },
        }),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /Solana is switched off on this deployment: only Base is in use/);
      assert.match(text, /Never offer or attempt a Solana wallet/);
    } finally {
      await endpoint.close();
      await keys.close();
    }
  });
});

describe('a tool call with no person on it', async () => {
  const stubClient = () => {
    const calls: string[] = [];
    return {
      calls,
      client: {
        stockPlans: async (userRef: string) => { calls.push(userRef); return { plans: [], summary: 'none' }; },
        search: async (_query: string, options: { userRef?: string }) => { calls.push(options.userRef ?? ''); return { items: [] }; },
      } as unknown as Parameters<typeof createToolHandlers>[0]['client'],
    };
  };

  it('refuses rather than filing a plan under nobody', async () => {
    const { client, calls } = stubClient();
    const handlers = createToolHandlers({ client });
    const result = await handlers.plans({});
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? '', /signed-in person or an explicit user_ref/);
    assert.deepEqual(calls, []);
  });

  it('files under the signed-in person when the transport proved who they are', async () => {
    const { client, calls } = stubClient();
    const handlers = createToolHandlers({ client, defaultUserRef: 'clerk:user_abc' });
    const result = await handlers.plans({});
    assert.notEqual(result.isError, true);
    assert.deepEqual(calls, ['clerk:user_abc']);
    // An explicit reference still wins, for a client acting for someone else.
    await handlers.plans({ user_ref: 'photon:+2340000000000' });
    assert.deepEqual(calls, ['clerk:user_abc', 'photon:+2340000000000']);
  });
});

describe('a flight buy over the remote MCP endpoint', async () => {
  it('publishes the traveler on the buy tool and forwards it to the quote', async () => {
    const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
    const api = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        seen.push({ path: req.url ?? '', body });
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.url === '/v1/quote') {
          return send(200, {
            quote_id: 'qte_flight_1',
            merchant: 'opencommerce',
            title: 'Air Peace Limited: LOS→ABV nonstop',
            quantity: 1,
            total: { amount: '145.76', currency: 'USD' },
            payment_method: 'vaulted_card',
            mode: 'handoff',
          });
        }
        if (req.url === '/v1/orders') {
          return send(201, {
            order_id: 'ord_' + 'a'.repeat(24),
            status: 'awaiting_user',
            approval_url: 'https://review.bailey.test/approve?order=x',
          });
        }
        return send(404, { error: 'not_found' });
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const keys = await jwksServer();
    const endpoint = await serve(createMcpHttp({
      publicUrl: 'https://mcp.bailey.test',
      apiUrl,
      apiKey: 'x'.repeat(24),
      clerk: { issuer: keys.issuer, audience: 'https://mcp.bailey.test/mcp' },
    }));
    try {
      const token = await keys.sign({ sub: 'user_abc' }, { audience: 'https://mcp.bailey.test/mcp' });
      const call = (id: number, method: string, params: Record<string, unknown>) =>
        fetch(`${endpoint.url}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
      const init = await call(1, 'initialize', {
        protocolVersion: '2026-07-28',
        capabilities: {},
        clientInfo: { name: 'claude', version: '1' },
      });
      assert.equal(init.status, 200);
      await init.text();
      const listing = await (await call(2, 'tools/list', {})).text();
      assert.match(listing, /"traveler"/, 'the buy tool publishes the traveler');
      const called = await call(3, 'tools/call', {
        name: 'buy',
        arguments: {
          item_id: 'opencommerce:p_flight_1@Airline',
          delivery: { address: { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' } },
          traveler: { name: 'Nonso Onah', date_of_birth: '1990-05-12', gender: 'm', email: 'nonso@example.com', phone: '+2348012345678' },
          max_spend: { amount: '145.76', currency: 'USD' },
          idempotency_key: 'k-flight-1',
        },
      });
      const calledText = await called.text();
      const quote = seen.find((entry) => entry.path === '/v1/quote');
      assert.ok(quote, `the quote was asked for: ${calledText.slice(0, 300)}`);
      assert.deepEqual(quote.body.traveler, {
        name: 'Nonso Onah',
        date_of_birth: '1990-05-12',
        gender: 'm',
        email: 'nonso@example.com',
        phone: '+2348012345678',
      });
    } finally {
      await endpoint.close();
      await keys.close();
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  });
});
