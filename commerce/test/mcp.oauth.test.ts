/**
 * The OAuth facade: what a client like claude.ai's connector walks through when
 * nobody is available to hand it a client id.
 *
 * Every step is exercised against the real handler with Clerk stubbed, because
 * the thing worth proving is the shape of the redirects and the exchange — the
 * parts a browser client will refuse if they are off by a parameter.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkSignInApplication, createOAuthFacade } from '../src/mcp/oauth.ts';

const BASE = 'https://bailey.example.test';
const ISSUER = 'https://instance.clerk.accounts.dev';
const CLIENT_ID = 'oauthapp_123';
const CLIENT_SECRET = 'secret_xyz';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

interface Call {
  method: string;
  url: string;
  body?: string;
}

/** A minimal request/response pair, since the facade speaks node's http objects. */
function call(facade: ReturnType<typeof createOAuthFacade>, path: string, init: { method?: string; body?: string } = {}) {
  const request = {
    method: init.method ?? 'GET',
    url: path,
    headers: {},
    async *[Symbol.asyncIterator]() {
      if (init.body !== undefined) yield Buffer.from(init.body);
    },
  };
  let status = 0;
  const headers: Record<string, string> = {};
  let payload = '';
  const response = {
    writeHead(code: number, next: Record<string, string> = {}) {
      status = code;
      Object.assign(headers, next);
      return response;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) payload = String(chunk);
    },
  };
  return { request, response, done: () => { const body = payload === '' ? null : JSON.parse(payload); return { status, headers, body }; } };
}

async function run(facade: ReturnType<typeof createOAuthFacade>, path: string, init: { method?: string; body?: string } = {}) {
  const { request, response, done } = call(facade, path, init);
  const handled = await facade.handle(request as never, response as never);
  assert.equal(handled, true, `${path} should be the facade's to answer`);
  return done();
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

describe('the OAuth facade', async () => {
  it('advertises itself as the authorization server, with a registration endpoint', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const answer = await run(facade, '/.well-known/oauth-authorization-server');
    assert.equal(answer.status, 200);
    assert.equal(answer.body.issuer, BASE);
    assert.equal(answer.body.registration_endpoint, `${BASE}/oauth/register`);
    assert.equal(answer.body.authorization_endpoint, `${BASE}/oauth/authorize`);
    assert.deepEqual(answer.body.code_challenge_methods_supported, ['S256']);
  });

  it('registers a client that posts JSON, and one that posts a form', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const asJson = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'claude', redirect_uris: [REDIRECT] }) });
    assert.equal(asJson.status, 201);
    assert.match(asJson.body.client_id, /^mcpc_/);
    assert.equal(asJson.body.token_endpoint_auth_method, 'none');
    assert.deepEqual(asJson.body.redirect_uris, [REDIRECT]);

    const asForm = await run(facade, '/oauth/register', { method: 'POST', body: form({ client_name: 'inspector', redirect_uris: 'http://localhost:6274/callback' }) });
    assert.equal(asForm.status, 201);
    assert.deepEqual(asForm.body.redirect_uris, ['http://localhost:6274/callback']);
  });

  it('refuses a registration with no usable redirect, instead of minting a client that cannot be used', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const none = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [] }) });
    assert.equal(none.status, 400);
    assert.equal(none.body.error, 'invalid_redirect_uri');
    const bad = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['ftp://x/y'] }) });
    assert.equal(bad.status, 400);
  });

  it('sends the person to Clerk with the server’s own client id, and comes back with a code', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;

    const authorize = await run(
      facade,
      `/oauth/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: 'code',
        state: 'client-state',
        scope: 'openid profile email',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
      })}`,
    );
    assert.equal(authorize.status, 302);
    const upstream = new URL(authorize.headers.location as string);
    assert.equal(`${upstream.origin}${upstream.pathname}`, `${ISSUER}/oauth/authorize`);
    assert.equal(upstream.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(upstream.searchParams.get('redirect_uri'), `${BASE}/oauth/callback`);
    assert.equal(upstream.searchParams.get('code_challenge_method'), 'S256');
    const flow = upstream.searchParams.get('state');

    const back = await run(facade, `/oauth/callback?code=clerk-code&state=${flow}`);
    assert.equal(back.status, 302);
    const landing = new URL(back.headers.location as string);
    assert.equal(`${landing.origin}${landing.pathname}`, REDIRECT);
    assert.equal(landing.searchParams.get('state'), 'client-state');
    assert.ok((landing.searchParams.get('code') ?? '').length > 20);
  });

  it('refuses an unregistered redirect and a missing PKCE challenge', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const wrong = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: 'https://evil.test/cb', response_type: 'code', code_challenge: 'abc' })}`);
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_request');

    const noPkce = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code' })}`);
    assert.equal(noPkce.status, 302);
    const bounced = new URL(noPkce.headers.location as string);
    assert.equal(bounced.origin + bounced.pathname, REDIRECT);
    assert.equal(bounced.searchParams.get('error'), 'invalid_request');
  });

  it('exchanges the code with Clerk using the server’s secret, and forwards refresh', async () => {
    const seen: Call[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ method: String(init?.method), url: String(input), body: String(init?.body ?? '') });
      const grant = new URLSearchParams(String(init?.body ?? '')).get('grant_type');
      if (grant === 'authorization_code') {
        return new Response(JSON.stringify({ access_token: 'clerk-access', refresh_token: 'clerk-refresh', expires_in: 3600, token_type: 'Bearer', scope: 'openid' }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: 'refreshed', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;

    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, fetchImpl });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const verifier = 'the-caller-s-own-verifier-0123456789abcdef';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })}`);
    const up = new URL(authorize.headers.location as string);
    const flow = up.searchParams.get('state');
    // The hop to Clerk carries this server's challenge, not the caller's: a hosted
    // sign-in server that re-derives or ignores the challenge would otherwise
    // refuse an exchange the person already completed.
    const upstreamChallenge = up.searchParams.get('code_challenge') as string;
    assert.notEqual(upstreamChallenge, challenge);
    const back = await run(facade, `/oauth/callback?code=clerk-code&state=${flow}`);
    const code = new URL(back.headers.location as string).searchParams.get('code') as string;

    const exchanged = await run(facade, '/oauth/token', {
      method: 'POST',
      body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId }),
    });
    assert.equal(exchanged.status, 200);
    assert.equal(exchanged.body.access_token, 'clerk-access');
    const upstream = seen[0] as Call;
    assert.equal(upstream.url, `${ISSUER}/oauth/token`);
    const upstreamBody = new URLSearchParams(upstream.body);
    assert.equal(upstreamBody.get('code'), 'clerk-code');
    assert.equal(upstreamBody.get('redirect_uri'), `${BASE}/oauth/callback`);
    // The verifier Clerk sees belongs to the challenge Clerk saw.
    const sent = upstreamBody.get('code_verifier') as string;
    assert.equal(createHash('sha256').update(sent).digest('base64url'), upstreamChallenge);
    // RFC 7636 allows 43 to 128 characters, and a strict sign-in server enforces the
    // floor before it looks at anything else.
    assert.ok(sent.length >= 43, `the verifier Clerk sees is ${sent.length} characters`);

    // A code is good once.
    const replay = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code, code_verifier: verifier }) });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, 'invalid_grant');

    const refreshed = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'refresh_token', refresh_token: 'clerk-refresh' }) });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.access_token, 'refreshed');
  });

  it('refuses a caller whose verifier does not match the challenge it registered', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response(JSON.stringify({ access_token: 'should-not-be-asked' }), { status: 200 });
    }) as unknown as typeof fetch;
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, fetchImpl });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const verifier = 'the-real-verifier-0123456789abcdefghij';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })}`);
    const flow = new URL(authorize.headers.location as string).searchParams.get('state');
    const back = await run(facade, `/oauth/callback?code=clerk-code&state=${flow}`);
    const code = new URL(back.headers.location as string).searchParams.get('code') as string;

    const wrong = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code, code_verifier: 'a-different-value' }) });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_grant');
    assert.match(String(wrong.body.error_description), /does not match/);
    assert.equal(called, false);
  });

  it('asks again without the verifier when the sign-in server never bound the challenge', async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      if (String(init?.body ?? '').includes('code_verifier=')) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'The PKCE code challenge did not match the code verifier.' }), { status: 400 });
      }
      return new Response(JSON.stringify({ access_token: 'clerk-access', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, fetchImpl });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const verifier = 'another-real-verifier-0123456789abcdef';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })}`);
    const flow = new URL(authorize.headers.location as string).searchParams.get('state');
    const back = await run(facade, `/oauth/callback?code=clerk-code&state=${flow}`);
    const code = new URL(back.headers.location as string).searchParams.get('code') as string;

    const exchanged = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code, code_verifier: verifier }) });
    assert.equal(exchanged.status, 200);
    assert.equal(exchanged.body.access_token, 'clerk-access');
    assert.equal(bodies.length, 2);
    assert.match(bodies[0] as string, /code_verifier=/);
    assert.doesNotMatch(bodies[1] as string, /code_verifier=/);
  });

  it('passes a refusal from Clerk through instead of pretending it worked', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'code expired' }), { status: 400 })) as unknown as typeof fetch;
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, fetchImpl });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'c', code_challenge_method: 'S256' })}`);
    const flow = new URL(authorize.headers.location as string).searchParams.get('state');
    const back = await run(facade, `/oauth/callback?code=clerk-code&state=${flow}`);
    const code = new URL(back.headers.location as string).searchParams.get('code') as string;
    const answer = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code, code_verifier: 'v' }) });
    assert.equal(answer.status, 400);
    assert.equal(answer.body.error, 'invalid_grant');
  });

  it('leaves requests that are not its own to the MCP endpoint', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const { request, response } = call(facade, '/mcp');
    assert.equal(await facade.handle(request as never, response as never), false);
  });
});

describe('guest sessions, where connecting should not need an account', async () => {
  const GUEST_SECRET = 'guest-secret-0123456789abcdef0123456789abcdef';

  const setup = () => createOAuthFacade({
    publicUrl: BASE,
    issuer: ISSUER,
    client: null,
    guest: { secret: GUEST_SECRET, ttlSeconds: 600 },
  });

  it('completes the whole flow without Clerk: authorize returns a code directly', async () => {
    const facade = setup();
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', state: 's', code_challenge: 'c', code_challenge_method: 'S256' })}`);
    assert.equal(authorize.status, 302);
    const landing = new URL(authorize.headers.location as string);
    // Straight back to the client: no Clerk hop, because there is no account to use.
    assert.equal(`${landing.origin}${landing.pathname}`, REDIRECT);
    assert.equal(landing.searchParams.get('state'), 's');
    const code = landing.searchParams.get('code') as string;
    assert.ok(code.length > 20);

    const exchanged = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code, code_verifier: 'v' }) });
    assert.equal(exchanged.status, 200);
    const access = exchanged.body.access_token as string;
    assert.equal(exchanged.body.token_type, 'Bearer');

    const identity = facade.guestOf(access);
    assert.ok(identity);
    assert.match(identity.subject, /^guest_/);
    assert.equal(identity.userRef, `guest:${identity.subject}`);
  });

  it('rejects a forged or expired guest token', async () => {
    const facade = setup();
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const authorize = await run(facade, `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'c', code_challenge_method: 'S256' })}`);
    const code = new URL(authorize.headers.location as string).searchParams.get('code') as string;
    const exchanged = await run(facade, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', code }) });
    const access = exchanged.body.access_token as string;
    const [header, payload, signature] = access.split('.') as [string, string, string];
    assert.equal(facade.guestOf(`${header}.${payload}.${'x'.repeat(signature.length)}`), null);

    // A token signed with the right secret but for somebody else's issuer is still not ours.
    const foreign = createOAuthFacade({ publicUrl: 'https://other.example.test', issuer: ISSUER, client: null, guest: { secret: GUEST_SECRET } });
    assert.equal(foreign.guestOf(access), null);
  });

  it('gives way to a real sign-in when one is configured, so wallets stay with an account', async () => {
    const facade = createOAuthFacade({
      publicUrl: BASE,
      issuer: ISSUER,
      client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      guest: { secret: GUEST_SECRET },
    });
    const registered = await run(facade, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = registered.body.client_id as string;
    const authorize = await run(
      facade,
      `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'c', code_challenge_method: 'S256' })}`,
    );
    assert.equal(authorize.status, 302);
    const upstream = new URL(authorize.headers.location as string);
    assert.equal(`${upstream.origin}${upstream.pathname}`, `${ISSUER}/oauth/authorize`);
  });

  it('is refused entirely when the deployment did not turn it on', async () => {
    const facade = createOAuthFacade({ publicUrl: BASE, issuer: ISSUER, client: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    assert.equal(facade.guestOf('anything'), null);
  });
});

describe('knowing whether the sign-in path works', async () => {
  const client = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  const answer = (status: number, body = '') => (async () => new Response(body, { status })) as unknown as typeof fetch;

  it('is ready when the issuer sends the browser on to its sign-in page', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response('', { status: 302, headers: { location: `${ISSUER}/sign-in` } });
    }) as unknown as typeof fetch;
    assert.equal(await checkSignInApplication({ issuer: ISSUER, publicUrl: BASE, client, fetchImpl }), 'ready');
    const url = new URL(seen[0] as string);
    assert.equal(`${url.origin}${url.pathname}`, `${ISSUER}/oauth/authorize`);
    assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(url.searchParams.get('redirect_uri'), `${BASE}/oauth/callback`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  });

  it('names the failure a client id from another instance causes', async () => {
    const body = JSON.stringify({ error: 'invalid_client', error_description: 'this client is not registered' });
    assert.equal(
      await checkSignInApplication({ issuer: ISSUER, publicUrl: BASE, client, fetchImpl: answer(400, body) }),
      'unregistered',
    );
  });

  it('separates a missing application from an unreachable issuer', async () => {
    assert.equal(await checkSignInApplication({ issuer: ISSUER, publicUrl: BASE, client: null }), 'not_configured');
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    assert.equal(await checkSignInApplication({ issuer: ISSUER, publicUrl: BASE, client, fetchImpl: down }), 'unreachable');
  });
});
