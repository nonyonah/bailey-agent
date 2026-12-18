/**
 * A person's store connection: authorize once, then read the tokens back.
 *
 * The tokens are a credential, so the two things worth proving are that they are
 * stored encrypted and that a read near expiry refreshes and keeps the rotated
 * pair — the old refresh token is dead the moment it is used.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/core/store.ts';
import { ChowdeckConnections } from '../src/merchants/chowdeck/connection.ts';

let server: Server;
let base: string;
let directory: string;
let store: Store;
/** One key, because a connection is written by one instance and read by another. */
const key = randomBytes(32);

const tokensIssued: string[] = [];

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-chowdeck-connection-'));
  store = new Store(path.join(directory, 'stores.db'));
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      const send = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (path === '/.well-known/oauth-protected-resource/mcp') {
        return send({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['catalog:read'] });
      }
      if (path === '/.well-known/oauth-authorization-server') {
        return send({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (path === '/token') {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (form.get('grant_type') === 'authorization_code') {
          if (form.get('code') !== 'code-1') {
            response.writeHead(400, { 'content-type': 'application/json' });
            return response.end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }));
          }
          tokensIssued.push('access-1');
          return send({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'catalog:read' });
        }
        if (form.get('grant_type') === 'refresh_token') {
          if (form.get('refresh_token') !== 'refresh-1') {
            response.writeHead(400, { 'content-type': 'application/json' });
            return response.end(JSON.stringify({ error: 'invalid_grant', error_description: 'stale refresh token' }));
          }
          tokensIssued.push('access-2');
          return send({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
        }
        response.writeHead(400, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      }
      response.writeHead(404);
      response.end('not found');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake issuer did not start');
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

function connections(now?: () => number) {
  return new ChowdeckConnections({
    store,
    key,
    environment: { resource: `${base}/mcp`, issuer: base },
    clientId: 'https://commerce.example/oauth/client-metadata.json',
    redirectUri: 'https://commerce.example/oauth/callback',
    ...(now ? { now } : {}),
  });
}

describe('a chowdeck connection', async () => {
  it('sends the person to the store with the resource, the scope and a PKCE challenge', async () => {
    const chowdeck = connections();
    const started = await chowdeck.start('user-hash-1');
    const url = new URL(started.url);
    assert.equal(url.origin + url.pathname, `${base}/authorize`);
    assert.equal(url.searchParams.get('client_id'), 'https://commerce.example/oauth/client-metadata.json');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://commerce.example/oauth/callback');
    assert.equal(url.searchParams.get('resource'), `${base}/mcp`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.match(url.searchParams.get('scope') ?? '', /checkout:write/);
    assert.equal(url.searchParams.get('state'), started.state);
  });

  it('exchanges the code, stores it encrypted, and reads it back', async () => {
    const chowdeck = connections();
    const started = await chowdeck.start('user-hash-2');
    const done = await chowdeck.finish({ code: 'code-1', state: started.state });
    assert.equal(done.userRefHash, 'user-hash-2');

    const tokens = await chowdeck.tokens('user-hash-2');
    assert.equal(tokens?.accessToken, 'access-1');
    assert.equal(tokens?.refreshToken, 'refresh-1');

    // What is stored is ciphertext, not the token.
    const row = await store.oauthConnection('user-hash-2', 'chowdeck');
    assert.ok(row);
    assert.ok(!row.data.includes('access-1'));
    assert.ok(!Buffer.from(row.data, 'base64').toString('utf8').includes('access-1'));
  });

  it('refuses a replayed callback and an unknown state', async () => {
    const chowdeck = connections();
    const started = await chowdeck.start('user-hash-3');
    await chowdeck.finish({ code: 'code-1', state: started.state });
    await assert.rejects(chowdeck.finish({ code: 'code-1', state: started.state }), /unknown or already used/);
    await assert.rejects(chowdeck.finish({ code: 'code-1', state: 'made-up' }), /unknown or already used/);
  });

  it('completes a sign-in that comes back to an instance that never minted it', async () => {
    const first = connections();
    const started = await first.start('user-hash-5');
    // A restart or a second instance between the link and the callback: nothing here
    // remembers the state, and the person's completed sign-in still has to land.
    const restarted = connections();
    const done = await restarted.finish({ code: 'code-1', state: started.state });
    assert.equal(done.userRefHash, 'user-hash-5');
    const tokens = await restarted.tokens('user-hash-5');
    assert.equal(tokens?.accessToken, 'access-1');
  });

  it('refuses a state that has been tampered with', async () => {
    const chowdeck = connections();
    const started = await chowdeck.start('user-hash-6');
    const raw = Buffer.from(started.state, 'base64url');
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff;
    const forged = raw.toString('base64url');
    await assert.rejects(chowdeck.finish({ code: 'code-1', state: forged }), /unknown or already used/);
  });

  it('remakes an expired link for the same person, while it is still theirs to remake', async () => {
    const minted = await connections().start('user-hash-7');
    // Forty minutes on: past the link's own life, inside the day it may be remade.
    const later = () => Date.now() + 40 * 60_000;
    const fresh = await connections(later).restart(minted.state);
    assert.ok(fresh !== null);
    assert.notEqual(fresh.state, minted.state);
    assert.equal(new URL(fresh.url).searchParams.get('state'), fresh.state);
    // The remade link finishes on an instance that never saw either one.
    const done = await connections(later).finish({ code: 'code-1', state: fresh.state });
    assert.equal(done.userRefHash, 'user-hash-7');
  });

  it('refuses to remake a link it did not send, or one that is a stale message by now', async () => {
    const minted = await connections().start('user-hash-8');
    assert.equal(await connections().restart('not-a-state-we-sent'), null);
    // Two days on, a link is an old message rather than a person still looking.
    assert.equal(await connections(() => Date.now() + 2 * 24 * 3600_000).restart(minted.state), null);
  });

  it('keeps a link alive when the store fails the exchange, so the person can retry', async () => {
    const chowdeck = connections();
    const minted = await chowdeck.start('user-hash-10');
    await assert.rejects(chowdeck.finish({ code: 'not-a-real-code', state: minted.state }));
    // The store blinked; the link is still the person's to finish.
    const done = await chowdeck.finish({ code: 'code-1', state: minted.state });
    assert.equal(done.userRefHash, 'user-hash-10');
  });

  it('refuses to remake a link that has already been used', async () => {
    const chowdeck = connections();
    const minted = await chowdeck.start('user-hash-9');
    await chowdeck.finish({ code: 'code-1', state: minted.state });
    assert.equal(await chowdeck.restart(minted.state), null);
  });

  it('refreshes near expiry and keeps the rotated pair', async () => {
    const first = connections();
    const started = await first.start('user-hash-4');
    const done = await first.finish({ code: 'code-1', state: started.state });

    // Thirty seconds before the hour is up: inside the refresh margin.
    const later = connections(() => done.expiresAt - 30_000);
    const refreshed = await later.tokens('user-hash-4');
    assert.equal(refreshed?.accessToken, 'access-2');
    assert.equal(refreshed?.refreshToken, 'refresh-2');

    // The rotated pair is what is stored now, so the next read is the new token.
    const again = await later.tokens('user-hash-4');
    assert.equal(again?.accessToken, 'access-2');
  });

  it('forgets a connection on request', async () => {
    const chowdeck = connections();
    const started = await chowdeck.start('user-hash-5');
    await chowdeck.finish({ code: 'code-1', state: started.state });
    assert.equal(await chowdeck.disconnect('user-hash-5'), true);
    assert.equal(await chowdeck.tokens('user-hash-5'), null);
    assert.equal(await chowdeck.disconnect('user-hash-5'), false);
  });
});
