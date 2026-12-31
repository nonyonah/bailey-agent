/**
 * Passkeys belong to a site: one made on the public domain works there and not
 * on the platform host, and one made on the platform host works there and not
 * on the public domain. A person can hold one on each, the pages count only the
 * passkey made for the address they are opened on, and a passkey is removed
 * only after confirming with a passkey on the address doing the removing.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteTerms } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import type { CardVault } from '../src/payments/vault.ts';
import { registerPasskey, signInWithPasskey, type TestPasskey } from './webauthn.ts';
import { approveLink, passkeyLink } from '../src/api/limitslink.ts';

const PUBLIC_ORIGIN = 'https://bailey.riftlabs.xyz';
const PUBLIC_HOST = 'bailey.riftlabs.xyz';
const RAILWAY_ORIGIN = 'https://bailey-commerce-production.up.railway.app';
const RAILWAY_HOST = 'bailey-commerce-production.up.railway.app';
const userSalt = 'd'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000010';
const naira = (value: string) => parseMoney(value, 'NGN');

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('300000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

function termsFor(): QuoteTerms {
  const now = Date.now();
  return {
    merchant: 'cinema',
    itemId: 'cinema:viva:enugu',
    title: 'Viva Enugu. The Angry Birds Movie 3. 2026-12-29 18:00. 2 Ticket',
    quantity: 2,
    unitPrice: naira('10000.00'),
    subtotal: naira('20000.00'),
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total: naira('20000.00'),
    totalIsFinal: false,
    paymentMethod: 'card',
    mode: 'handoff',
    delivery: { summary: 'Ada Okonkwo', targetHash: 'h'.repeat(43) },
    createdAt: now,
    expiresAt: now + 15 * 60 * 1000,
  };
}

let db: Store;
let directory: string;
let developerId: string;
let apiKey: string;
let server: Server;
let base: string;

const vault: CardVault = {
  id: 'agentcard',
  enabled: true,
  merchantCheck: async () => 'supported',
  prepare: async () => ({ transactionId: 'card_1', nextAction: 'payment_ready' }),
  placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', injectionRef: 'card_1' }),
  status: async () => 'paid',
};

const cinemaAdapter: MerchantAdapter = {
  id: 'cinema',
  modes: ['handoff'],
  rails: ['card_vault', 'bank_transfer'],
  allowlist: ['web.vivacinemas.com'],
  selfPays: true,
  search: async () => ({ items: [], cached: false }) as never,
  item: async () => ({}) as never,
  quote: async () => ({}) as never,
  startOrder: async () => ({ merchantOrderId: 'bk_1' }),
  getStatus: async () => null,
  payByCard: async () => ({ kind: 'paid', transactionId: 'card_1', injection: { filled: [], expiryCombined: false } }),
};

/** A call carrying the Host of the page the browser would be on. */
function call(host: string, route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const request = httpRequest(
      `${base}${route}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          host,
          'x-api-key': apiKey,
          accept: 'application/json',
          ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as Record<string, any> });
          } catch {
            reject(new Error(`unreadable answer (${response.statusCode}): ${text.slice(0, 200)}`));
          }
        });
      },
    );
    request.on('error', reject);
    if (payload !== null) request.write(payload);
    request.end();
  });
}

async function cinemaOrder(key: string): Promise<Record<string, any>> {
  const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
  await db.rememberQuote(developerId, quoteId, termsFor());
  const created = await call(PUBLIC_HOST, '/v1/orders', {
    quote_id: quoteId,
    idempotency_key: key,
    max_spend: { amount: '25000.00', currency: 'NGN' },
    user_ref: USER_REF,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

function linkParams(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams);
}

async function enroll(host: string, userRef: string, origin: string, rpID: string): Promise<TestPasskey> {
  // A passkey is created from the passkey management link, never from an order link.
  const link = await call(host, `/v1/passkeys/link?user_ref=${encodeURIComponent(userRef)}`);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  const params = linkParams(String(link.body.url));
  const asked = await call(host, '/approve/passkey/options', { kind: 'register', ...params });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const options = asked.body.options as { challenge: string; rp: { id: string } };
  assert.equal(options.rp.id, rpID, 'the passkey is made for the address the page is on');
  const made = registerPasskey({ challenge: options.challenge, origin, rpID });
  const verified = await call(host, '/approve/passkey/verify', {
    kind: 'register',
    challenge_id: asked.body.challengeId,
    response: made.response,
    ...params,
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  return made.passkey;
}

async function approve(host: string, params: Record<string, string>, passkey: TestPasskey, origin: string, rpID: string): Promise<{ status: number; body: Record<string, any> }> {
  const asked = await call(host, '/approve/order/passkey/options', { kind: 'approve', ...params });
  if (asked.status !== 200) return asked;
  const options = asked.body.options as { challenge: string; rpId: string };
  const assertion = signInWithPasskey({ challenge: options.challenge, origin, rpID, passkey });
  return call(host, '/approve/order/passkey/verify', {
    kind: 'approve',
    challenge_id: asked.body.challengeId,
    response: assertion,
    ...params,
  });
}

describe('a passkey is made for one site and kept beside the other', () => {
  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-passkey-domains-'));
    db = new Store(path.join(directory, 'domains.db'));
    const developer = await db.registerDeveloper({ name: 'Passkey domains', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(cinemaAdapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: PUBLIC_ORIGIN,
      publicUrl: PUBLIC_ORIGIN,
      passkeyOrigins: [RAILWAY_ORIGIN],
      caps: () => caps,
      vault,
      // The passkey link and the passkey page's own routes sit with the stocks
      // routes; the tests only use their ceremonies.
      stocks: {} as never,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('counts a passkey only on the site it was made for, and lets the person create one on each', async () => {
    const created = await cinemaOrder('domains-1');
    assert.equal(new URL(String(created.approval_url)).host, PUBLIC_HOST, 'links still point at the public domain');
    const params = linkParams(String(created.approval_url));

    // Nothing enrolled yet on either site.
    const before = await call(PUBLIC_HOST, `/approve/order/data?${new URLSearchParams(params).toString()}`);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.enrolled, false);
    assert.deepEqual(before.body.passkeys, []);

    // The order link is not the passkey link: it cannot enrol the first passkey.
    const byOrder = await call(PUBLIC_HOST, '/approve/order/passkey/options', { kind: 'register', ...params });
    assert.equal(byOrder.status, 403, JSON.stringify(byOrder.body));
    assert.equal(byOrder.body.error, 'forbidden');
    assert.equal(
      (await call(PUBLIC_HOST, `/approve/order/data?${new URLSearchParams(params).toString()}`)).body.enrolled,
      false,
      'nothing was enrolled from the order link',
    );

    // The person makes their passkey on the public domain from their passkey link.
    const publicPasskey = await enroll(PUBLIC_HOST, USER_REF, PUBLIC_ORIGIN, PUBLIC_HOST);
    const afterPublic = await call(PUBLIC_HOST, `/approve/order/data?${new URLSearchParams(params).toString()}`);
    assert.equal(afterPublic.body.enrolled, true, 'enrolled on the site the passkey was made on');
    assert.deepEqual(afterPublic.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]), [[PUBLIC_HOST, true]]);

    // The same person opening the page on the Railway host is not enrolled there:
    // a passkey made for bailey.riftlabs.xyz cannot answer for that host.
    const onRailway = await call(RAILWAY_HOST, `/approve/order/data?${new URLSearchParams(params).toString()}`);
    assert.equal(onRailway.status, 200, JSON.stringify(onRailway.body));
    assert.equal(onRailway.body.enrolled, false, 'a passkey made for another domain is not counted here');
    assert.deepEqual(
      onRailway.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]),
      [[PUBLIC_HOST, false]],
      'the other domain passkey is listed, marked as another address',
    );

    // Approving on the Railway host before making a passkey there is refused.
    const refused = await call(RAILWAY_HOST, '/approve/order/passkey/options', { kind: 'approve', ...params });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    assert.match(String(refused.body.message), /no passkey yet/i);

    // A second passkey is made on the Railway host and kept beside the first.
    const railwayPasskey = await enroll(RAILWAY_HOST, USER_REF, RAILWAY_ORIGIN, RAILWAY_HOST);
    const both = await call(RAILWAY_HOST, `/approve/order/data?${new URLSearchParams(params).toString()}`);
    assert.equal(both.body.enrolled, true, 'now enrolled on the Railway host');
    assert.deepEqual(
      both.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]),
      [[PUBLIC_HOST, false], [RAILWAY_HOST, true]],
    );

    // The order link can never enrol a passkey; a fresh passkey link on a site
    // that already has one is refused too, and the passkey there stays.
    const again = await call(RAILWAY_HOST, '/approve/order/passkey/options', { kind: 'register', ...params });
    assert.equal(again.status, 403, JSON.stringify(again.body));
    assert.equal(again.body.error, 'forbidden');
    const railwayLink = await call(RAILWAY_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(USER_REF)}`);
    const secondOnSameSite = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...linkParams(String(railwayLink.body.url)) });
    assert.equal(secondOnSameSite.status, 409, JSON.stringify(secondOnSameSite.body));
    assert.equal(secondOnSameSite.body.error, 'conflict');

    // The order is approved on the Railway host with the passkey made there.
    const approved = await approve(RAILWAY_HOST, params, railwayPasskey, RAILWAY_ORIGIN, RAILWAY_HOST);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approved, true);
    assert.equal((await db.order(developerId, String(created.order_id))).approval !== null, true);

    // The passkey on the public domain still approves another order there.
    const second = await cinemaOrder('domains-2');
    const secondParams = linkParams(String(second.approval_url));
    const approvedPublic = await approve(PUBLIC_HOST, secondParams, publicPasskey, PUBLIC_ORIGIN, PUBLIC_HOST);
    assert.equal(approvedPublic.status, 200, JSON.stringify(approvedPublic.body));
    assert.equal(approvedPublic.body.approved, true);

    // A passkey made for the public domain cannot approve on the Railway host,
    // even when presented there.
    const third = await cinemaOrder('domains-3');
    const thirdParams = linkParams(String(third.approval_url));
    const wrongSite = await approve(RAILWAY_HOST, thirdParams, publicPasskey, RAILWAY_ORIGIN, RAILWAY_HOST);
    assert.notEqual(wrongSite.status, 200, 'a passkey from another domain cannot approve here');
  });

  it('lists the passkeys and removes one only after confirming with a passkey on this address', async () => {
    // A fresh person with a passkey on each domain: the management routes are
    // driven by the signed passkey link.
    const otherRef = 'photon:+2348000000011';
    const link = await call(PUBLIC_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(otherRef)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.equal(new URL(String(link.body.url)).host, PUBLIC_HOST, 'the passkey link uses the public domain');
    assert.deepEqual(link.body.domains, []);
    const passkeyParams = linkParams(String(link.body.url));

    // Enrol on the public domain through the passkey link's page routes.
    const asked = await call(PUBLIC_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const options = asked.body.options as { challenge: string; rp: { id: string } };
    assert.equal(options.rp.id, PUBLIC_HOST);
    const publicMade = registerPasskey({ challenge: options.challenge, origin: PUBLIC_ORIGIN, rpID: PUBLIC_HOST });
    const verified = await call(PUBLIC_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: asked.body.challengeId,
      response: publicMade.response,
      ...passkeyParams,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));

    // And on the Railway host.
    const railAsked = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(railAsked.status, 200, JSON.stringify(railAsked.body));
    const railOptions = railAsked.body.options as { challenge: string; rp: { id: string } };
    assert.equal(railOptions.rp.id, RAILWAY_HOST);
    const railMade = registerPasskey({ challenge: railOptions.challenge, origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    const railVerified = await call(RAILWAY_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: railAsked.body.challengeId,
      response: railMade.response,
      ...passkeyParams,
    });
    assert.equal(railVerified.status, 201, JSON.stringify(railVerified.body));

    const listed = await call(RAILWAY_HOST, `/approve/data?${new URLSearchParams(passkeyParams).toString()}`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.enrolled, true);
    assert.deepEqual(
      listed.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]),
      [[PUBLIC_HOST, false], [RAILWAY_HOST, true]],
    );
    const linkAfter = await call(PUBLIC_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(otherRef)}`);
    assert.deepEqual(linkAfter.body.domains.sort(), [PUBLIC_HOST, RAILWAY_HOST].sort());

    // Removing the public-domain passkey from the Railway host asks for the
    // Railway passkey first; the public-domain credential does not satisfy it.
    const optionsWrong = await call(RAILWAY_HOST, '/approve/passkey/remove/options', { domain: PUBLIC_HOST, ...passkeyParams });
    assert.equal(optionsWrong.status, 200, JSON.stringify(optionsWrong.body));
    const wrongAssertion = signInWithPasskey({
      challenge: (optionsWrong.body.options as { challenge: string }).challenge,
      origin: RAILWAY_ORIGIN,
      rpID: RAILWAY_HOST,
      passkey: publicMade.passkey,
    });
    const wrongVerify = await call(RAILWAY_HOST, '/approve/passkey/remove/verify', {
      domain: PUBLIC_HOST,
      challenge_id: optionsWrong.body.challengeId,
      response: wrongAssertion,
      ...passkeyParams,
    });
    assert.notEqual(wrongVerify.status, 200, 'the wrong passkey cannot remove one');
    assert.equal((await db.stockPasskey(db.userRefHash(otherRef, userSalt), PUBLIC_HOST)) !== null, true);

    // The Railway passkey confirms the removal.
    const optionsRight = await call(RAILWAY_HOST, '/approve/passkey/remove/options', { domain: PUBLIC_HOST, ...passkeyParams });
    assert.equal(optionsRight.status, 200, JSON.stringify(optionsRight.body));
    const rightAssertion = signInWithPasskey({
      challenge: (optionsRight.body.options as { challenge: string }).challenge,
      origin: RAILWAY_ORIGIN,
      rpID: RAILWAY_HOST,
      passkey: railMade.passkey,
    });
    const removed = await call(RAILWAY_HOST, '/approve/passkey/remove/verify', {
      domain: PUBLIC_HOST,
      challenge_id: optionsRight.body.challengeId,
      response: rightAssertion,
      ...passkeyParams,
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.removed, true);
    assert.deepEqual(
      removed.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]),
      [[RAILWAY_HOST, true]],
    );
    assert.equal(await db.stockPasskey(db.userRefHash(otherRef, userSalt), PUBLIC_HOST), null);

    // A domain with no passkey saved is not found.
    const missing = await call(RAILWAY_HOST, '/approve/passkey/remove/options', { domain: 'nope.example.com', ...passkeyParams });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
  });

  it('replaces the passkey on this address from the signed link only once a new one verifies', async () => {
    const lostRef = 'photon:+2348000000013';
    const userRefHash = db.userRefHash(lostRef, userSalt);
    const link = await call(PUBLIC_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(lostRef)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const params = linkParams(String(link.body.url));

    // A passkey on each address; the one on the Railway host is no longer on any
    // device the person holds.
    for (const [host, origin] of [[PUBLIC_HOST, PUBLIC_ORIGIN], [RAILWAY_HOST, RAILWAY_ORIGIN]] as const) {
      const asked = await call(host, '/approve/passkey/options', { kind: 'register', ...params });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const options = asked.body.options as { challenge: string };
      const made = registerPasskey({ challenge: options.challenge, origin, rpID: host });
      const verified = await call(host, '/approve/passkey/verify', {
        kind: 'register',
        challenge_id: asked.body.challengeId,
        response: made.response,
        ...params,
      });
      assert.equal(verified.status, 201, JSON.stringify(verified.body));
    }
    const lostCredential = (await db.stockPasskey(userRefHash, RAILWAY_HOST))?.credentialId;
    assert.equal(typeof lostCredential, 'string');

    // Without a valid link nothing is reset.
    const refused = await call(RAILWAY_HOST, '/approve/passkey/reset', { ...params, sig: 'f'.repeat(40) });
    assert.equal(refused.status, 410, JSON.stringify(refused.body));
    assert.notEqual(await db.stockPasskey(userRefHash, RAILWAY_HOST), null);

    // The signed link authorizes one replacement on the address the page is on;
    // it does not delete the passkey that is there, so dismissing the prompt
    // leaves the old one working.
    const reset = await call(RAILWAY_HOST, '/approve/passkey/reset', params);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.reset, true);
    assert.equal(reset.body.replace_pending, true);
    assert.equal(reset.body.domain, RAILWAY_HOST);
    assert.deepEqual(
      reset.body.passkeys.map((entry: { domain: string; current: boolean }) => [entry.domain, entry.current]),
      [[PUBLIC_HOST, false], [RAILWAY_HOST, true]],
    );
    assert.equal((await db.stockPasskey(userRefHash, RAILWAY_HOST))?.credentialId, lostCredential);
    assert.notEqual(await db.stockPasskey(userRefHash, PUBLIC_HOST), null);
    const data = await call(RAILWAY_HOST, `/approve/data?${new URLSearchParams(params).toString()}`);
    assert.equal(data.body.enrolled, true, 'the old passkey still works until a new one is enrolled');

    // The page now asks for a passkey on this address again, and a new one replaces the old.
    const again = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...params });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const options = again.body.options as { challenge: string; rp: { id: string } };
    assert.equal(options.rp.id, RAILWAY_HOST);
    const fresh = registerPasskey({ challenge: options.challenge, origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    const verified = await call(RAILWAY_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: again.body.challengeId,
      response: fresh.response,
      ...params,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    const replaced = await db.stockPasskey(userRefHash, RAILWAY_HOST);
    assert.equal(replaced?.credentialId, fresh.passkey.credentialId, 'the new passkey replaced the lost one');
    assert.notEqual(replaced?.credentialId, lostCredential);

    // The authorization is spent: another enrollment on this address is refused
    // until the link authorizes a new replacement.
    const replay = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...params });
    assert.equal(replay.status, 409, JSON.stringify(replay.body));
    assert.equal(replay.body.error, 'conflict');

    // The same signed link cannot re-arm itself: replaying the reset is refused,
    // so one link replaces the passkey at most once.
    const rearmed = await call(RAILWAY_HOST, '/approve/passkey/reset', params);
    assert.equal(rearmed.status, 409, JSON.stringify(rearmed.body));
    assert.equal(rearmed.body.error, 'conflict');
    assert.match(String(rearmed.body.message), /already replaced/);
    const afterReplay = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...params });
    assert.equal(afterReplay.status, 409, 'the spent link did not reopen enrollment');

    // A payment approval link is not a passkey link: it can never replace a passkey.
    const paymentLink = approveLink({
      secret: approvalSecret,
      origin: RAILWAY_ORIGIN,
      userRefHash,
      terms: { chain: 'base', asset: 'usdc', to: `0x${'1'.repeat(40)}`, amount: '1.00' },
    });
    const paymentParams = linkParams(paymentLink.url);
    const notPasskey = await call(RAILWAY_HOST, '/approve/passkey/reset', paymentParams);
    assert.equal(notPasskey.status, 403, JSON.stringify(notPasskey.body));
    assert.equal(notPasskey.body.error, 'forbidden');
    const stillSpent = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...paymentParams });
    assert.equal(stillSpent.status, 403, 'a payment link can never enrol a passkey');
    assert.equal(stillSpent.body.error, 'forbidden');

    // A fresh passkey link authorizes one more replacement.
    const freshParams = linkParams(passkeyLink({
      secret: approvalSecret,
      origin: RAILWAY_ORIGIN,
      userRefHash,
      now: Date.now() + 60_000,
    }).url);
    const reauthorized = await call(RAILWAY_HOST, '/approve/passkey/reset', freshParams);
    assert.equal(reauthorized.status, 200, JSON.stringify(reauthorized.body));
    assert.equal(reauthorized.body.reset, true);
    assert.equal(reauthorized.body.replace_pending, true);
    const reopened = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...freshParams });
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body));

    // The public-domain passkey was never touched.
    const stillPublic = await call(PUBLIC_HOST, `/approve/data?${new URLSearchParams(params).toString()}`);
    assert.equal(stillPublic.body.enrolled, true);
  });

  it('binds an enrollment to the link that started it, and never lets a payment link replace a passkey during an armed reset', async () => {
    const boundRef = 'photon:+2348000000014';
    const userRefHash = db.userRefHash(boundRef, userSalt);
    const link = await call(PUBLIC_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(boundRef)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const passkeyParams = linkParams(String(link.body.url));

    // The person enrols their passkey on the Railway host from the passkey link.
    const asked = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const made = registerPasskey({ challenge: (asked.body.options as { challenge: string }).challenge, origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    const verified = await call(RAILWAY_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: asked.body.challengeId,
      response: made.response,
      ...passkeyParams,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    const original = (await db.stockPasskey(userRefHash, RAILWAY_HOST))?.credentialId;

    // The passkey link arms one replacement on this address.
    const reset = await call(RAILWAY_HOST, '/approve/passkey/reset', passkeyParams);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));

    // A payment approval link for the same person cannot use the armed window:
    // it is not the passkey link, so it may not start a replacement.
    const paymentParams = linkParams(approveLink({
      secret: approvalSecret,
      origin: RAILWAY_ORIGIN,
      userRefHash,
      terms: { chain: 'base', asset: 'usdc', to: `0x${'2'.repeat(40)}`, amount: '2.00' },
    }).url);
    const byPayment = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...paymentParams });
    assert.equal(byPayment.status, 403, JSON.stringify(byPayment.body));
    assert.equal(byPayment.body.error, 'forbidden');

    // A different passkey link cannot spend the authorization this link armed.
    const otherParams = linkParams(passkeyLink({
      secret: approvalSecret,
      origin: RAILWAY_ORIGIN,
      userRefHash,
      now: Date.now() + 60_000,
    }).url);
    const byOther = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...otherParams });
    assert.equal(byOther.status, 409, JSON.stringify(byOther.body));
    assert.equal(byOther.body.error, 'conflict');

    // The challenge is bound to the link that asked for it: a challenge minted
    // for the passkey link cannot be verified with another passkey link's signature.
    const sameLink = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(sameLink.status, 200, JSON.stringify(sameLink.body));
    const replacement = registerPasskey({ challenge: (sameLink.body.options as { challenge: string }).challenge, origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    const crossed = await call(RAILWAY_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: sameLink.body.challengeId,
      response: replacement.response,
      ...otherParams,
    });
    assert.equal(crossed.status, 409, JSON.stringify(crossed.body));
    assert.equal(crossed.body.error, 'approval_required');
    assert.equal((await db.stockPasskey(userRefHash, RAILWAY_HOST))?.credentialId, original, 'nothing was replaced by the crossed verify');

    // The same link that armed and started it finishes the replacement once.
    const second = await call(RAILWAY_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const replacement2 = registerPasskey({ challenge: (second.body.options as { challenge: string }).challenge, origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    const done = await call(RAILWAY_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: second.body.challengeId,
      response: replacement2.response,
      ...passkeyParams,
    });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal((await db.stockPasskey(userRefHash, RAILWAY_HOST))?.credentialId, replacement2.passkey.credentialId);
  });

  it('leaves a passkey saved before domains were recorded off every domain, and lets the person enroll fresh there', async () => {
    const legacyRef = 'photon:+2348000000012';
    const userRefHash = db.userRefHash(legacyRef, userSalt);
    const made = registerPasskey({ challenge: 'legacy', origin: RAILWAY_ORIGIN, rpID: RAILWAY_HOST });
    await db.saveStockPasskey({
      userRefHash,
      credentialId: made.passkey.credentialId,
      publicKey: Buffer.from([1, 2, 3]),
      counter: 0,
      transports: ['internal'],
    });

    // A passkey with no recorded domain is not guessed onto any host.
    const link = await call(PUBLIC_HOST, `/v1/passkeys/link?user_ref=${encodeURIComponent(legacyRef)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.deepEqual(link.body.domains, []);
    const passkeyParams = linkParams(String(link.body.url));
    const onPublic = await call(PUBLIC_HOST, `/approve/data?${new URLSearchParams(passkeyParams).toString()}`);
    assert.equal(onPublic.body.enrolled, false, 'an unknown-domain passkey is not counted as set up');
    const onRailway = await call(RAILWAY_HOST, `/approve/data?${new URLSearchParams(passkeyParams).toString()}`);
    assert.equal(onRailway.body.enrolled, false, 'nor is it guessed onto the platform host');

    // The person can still enroll a new passkey where they are: the legacy row
    // does not block it, and the legacy row itself is left as it was.
    const asked = await call(PUBLIC_HOST, '/approve/passkey/options', { kind: 'register', ...passkeyParams });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const options = asked.body.options as { challenge: string };
    const fresh = registerPasskey({ challenge: options.challenge, origin: PUBLIC_ORIGIN, rpID: PUBLIC_HOST });
    const verified = await call(PUBLIC_HOST, '/approve/passkey/verify', {
      kind: 'register',
      challenge_id: asked.body.challengeId,
      response: fresh.response,
      ...passkeyParams,
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    assert.notEqual(await db.stockPasskey(userRefHash, PUBLIC_HOST), null);
    assert.equal(await db.stockPasskey(userRefHash, ''), null, 'the legacy passkey was revoked once a fresh passkey was enrolled');
  });
});
