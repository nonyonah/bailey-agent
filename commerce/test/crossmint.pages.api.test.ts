/**
 * The Crossmint vault pages: saving a card and approving one card allowance.
 *
 * The signed link is the credential. These tests hold the API to that: a link
 * minted for one person opens the session and files their card, a tampered or
 * expired link is refused, an allowance link is bound to its own order intent,
 * and the Crossmint vault is found even when the deployment's browser rail is
 * another vault.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteTerms } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { CommerceError } from '../src/core/errors.ts';
import { DisabledVault, type CardVault } from '../src/payments/vault.ts';
import type { CrossmintVault } from '../src/payments/crossmint.ts';
import { AgentcardVaultSessions } from '../src/payments/vaultsession.ts';
import { readCrossmintCardLink, readCrossmintVerifyLink } from '../src/api/limitslink.ts';
import { registerPasskey } from './webauthn.ts';

const userSalt = 'c'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000000';
const naira = (value: string) => parseMoney(value, 'NGN');

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('300000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

function termsFor(): QuoteTerms {
  const now = Date.now();
  const total = naira('20000.00');
  return {
    merchant: 'crossmint',
    itemId: 'crossmint:https://shop.example/products/widget',
    title: 'Widget',
    quantity: 1,
    unitPrice: total,
    subtotal: total,
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total,
    totalIsFinal: false,
    paymentMethod: 'vaulted_card',
    mode: 'handoff',
    delivery: { summary: 'Ada Okonkwo', targetHash: 'h'.repeat(43) },
    createdAt: now,
    expiresAt: now + 60 * 60 * 1000,
  };
}

describe('the Crossmint vault pages', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let developerId: string;
  let server: ReturnType<typeof createApiServer>;
  let startMode: 'save_card' | 'verify' | 'placed' = 'save_card';
  let vaultListFails = false;
  const seenIntents: Array<{ userRefHash: string; orderIntentId: string }> = [];

  const registered: Array<{ userRefHash: string; paymentMethodId: string; email: string; countryCode: string; languageCode?: string }> = [];
  const deleted: Array<{ userRefHash: string; paymentMethodId: string }> = [];
  const vaultStub = {
    id: 'crossmint' as const,
    enabled: true,
    clientKey: 'ck_test_123',
    userToken: async (userRefHash: string) => `jwt_${userRefHash}`,
    // The cards the person saved in the vault: the ownership record the route checks.
    listPaymentMethods: async () => {
      if (vaultListFails) throw new CommerceError('rail_unavailable', 'the vault did not answer');
      return [
        'pm_abc123', 'pm_def456', '7c1e5a93-2d4b-4f68-a0c9-3b8e6d2f1a47', 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', 'pm_card_one', 'pm_card_two', 'pm_unremovable',
      ].map((paymentMethodId) => ({ paymentMethodId, brand: null, last4: null, expMonth: null, expYear: null }));
    },
    deletePaymentMethod: async (userRefHash: string, paymentMethodId: string) => {
      if (paymentMethodId === 'pm_unremovable') {
        throw new CommerceError('rail_unavailable', 'crossmint refused to delete the card');
      }
      deleted.push({ userRefHash, paymentMethodId });
    },
    registerPaymentMethod: async (userRefHash: string, paymentMethodId: string, input: { email: string; countryCode: string; languageCode?: string }) => {
      // Crossmint refuses a card that belongs to another person: the JWT names
      // whose card it is. This fixture stands in for that refusal.
      if (paymentMethodId === 'pm_someone_elses') {
        throw new CommerceError('not_found', 'no such payment method for this user');
      }
      registered.push({ userRefHash, paymentMethodId, ...input });
    },
    readIntent: async (userRefHash: string, orderIntentId: string) => {
      seenIntents.push({ userRefHash, orderIntentId });
      return { orderIntentId, status: 'active', amount: { total: '20000.00', currency: 'NGN' } };
    },
    prepare: async () => ({ transactionId: 'oi_1', nextAction: 'payment_ready' }),
    merchantCheck: async () => 'supported',
    placeholder: async () => {
      throw new Error('not used in this test');
    },
    status: async () => 'pending',
  } as unknown as CrossmintVault;

  const adapter: MerchantAdapter & { vault: CardVault } = {
    id: 'crossmint',
    modes: ['handoff'],
    rails: ['card_vault'],
    allowlist: [],
    search: async () => ({ items: [], cached: false }),
    item: async () => ({}) as never,
    quote: async () => ({}) as never,
    startOrder: async () => {
      if (startMode === 'save_card') {
        throw new CommerceError('approval_required', 'no card is saved in the Crossmint vault for this person yet', {
          vault: 'crossmint',
          next_action: 'save_card',
        });
      }
      if (startMode === 'verify') {
        throw new CommerceError('approval_required', 'the person must approve this card allowance with their passkey before the checkout can be paid', {
          order_intent_id: 'oi_1',
          next_action: 'verification_required',
        });
      }
      return { merchantOrderId: 'cm_1', url: 'https://shop.example/order/1' };
    },
    getStatus: async () => null,
    vault: vaultStub,
  };

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-crossmint-pages-'));
    db = new Store(path.join(directory, 'pages.db'));
    const developer = await db.registerDeveloper({ name: 'Crossmint pages', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(adapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      // The deployment's browser rail is off; the Crossmint adapter carries its
      // own vault, and the pages must find it there.
      vault: new DisabledVault(),
      // The passkey link's ceremonies sit with the stocks routes.
      stocks: {} as never,
      web: {
        dir: directory,
        index: async () => Buffer.from('<!doctype html><html><body>app</body></html>'),
        asset: async () => null,
        typeOf: () => 'application/octet-stream',
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
    const response = await fetch(`${base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  async function orderFor(key: string): Promise<string> {
    const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
    await db.rememberQuote(developerId, quoteId, termsFor());
    const created = await call('/v1/orders', {
      quote_id: quoteId,
      idempotency_key: key,
      max_spend: { amount: '20000.00', currency: 'NGN' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(String(created.body.approval_url), /\/approve\?order=/, 'the person approves the order before the card is charged');
    const orderId = String(created.body.order_id);
    const stored = await db.order(developerId, orderId);
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
    });
    return orderId;
  }

  /** A passkey is created from the passkey management link, never from a card link. */
  async function enrollFromPasskeyLink(userRef: string): Promise<void> {
    const link = await call(`/v1/passkeys/link?user_ref=${encodeURIComponent(userRef)}`);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const params = Object.fromEntries(new URL(String(link.body.url)).searchParams);
    const asked = await fetch(`${base}/approve/passkey/options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'register', ...params }),
    });
    assert.equal(asked.status, 200, await asked.clone().text());
    const askedBody = (await asked.json()) as Record<string, any>;
    const options = askedBody.options as { challenge: string; rp: { id: string } };
    // A request on the API's own loopback has no page host of its own: the
    // passkey belongs to the public base URL this deployment links people to.
    assert.equal(options.rp.id, 'review.bailey.test');
    const made = registerPasskey({ challenge: options.challenge, origin: 'https://review.bailey.test', rpID: 'review.bailey.test' });
    const verified = await fetch(`${base}/approve/passkey/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'register', challenge_id: askedBody.challengeId, response: made.response, ...params }),
    });
    assert.equal(verified.status, 201, await verified.clone().text());
    assert.equal(((await verified.json()) as Record<string, any>).enrolled, true);
  }

  it('hands out the Crossmint card page from vault_status and vault_link', async () => {
    const status = await call(`/v1/vault/card?user_ref=${encodeURIComponent(USER_REF)}`);
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.vault, 'crossmint');
    assert.match(String(status.body.page_url), /\/crossmint\/card\?/);
    const link = new URL(String(status.body.page_url));
    assert.equal(
      readCrossmintCardLink({
        secret: approvalSecret,
        userRefHash: link.searchParams.get('u') ?? '',
        until: link.searchParams.get('until') ?? '',
        sig: link.searchParams.get('sig') ?? '',
      }).ok,
      true,
    );
    assert.ok(Array.isArray(status.body.cards));
    const session = await call('/v1/vault/session', { user_ref: USER_REF });
    assert.equal(session.status, 200, JSON.stringify(session.body));
    assert.match(String(session.body.url), /\/crossmint\/card\?/);
  });

  it('serves both pages as the app shell', async () => {
    const card = await fetch(`${base}/crossmint/card?u=u_${'a'.repeat(22)}&until=9999999999&sig=${'0'.repeat(40)}`);
    assert.equal(card.status, 200);
    assert.match(await card.text(), /<html/);
    const verify = await fetch(`${base}/crossmint/verify?u=u_${'a'.repeat(22)}&intent=oi_1&until=9999999999&sig=${'0'.repeat(40)}`);
    assert.equal(verify.status, 200);
    assert.match(await verify.text(), /<html/);
  });

  it('mints a signed save-card link when no card is saved, and the link opens the session and files the card', async () => {
    startMode = 'save_card';
    const orderId = await orderFor('crossmint-pages-save-1');
    const started = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.status, 'needs_card');
    const addCardUrl = String(started.body.add_card_url);
    assert.match(addCardUrl, /\/crossmint\/card\?/);
    assert.match(String(started.body.next_step), /Send this link to the person/);
    const link = new URL(addCardUrl);
    const u = link.searchParams.get('u') ?? '';
    const until = link.searchParams.get('until') ?? '';
    const sig = link.searchParams.get('sig') ?? '';
    assert.equal(readCrossmintCardLink({ secret: approvalSecret, userRefHash: u, until, sig }).ok, true);

    // No API key: the signed link is the credential.
    const session = await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`);
    assert.equal(session.status, 200);
    const sessionBody = (await session.json()) as Record<string, any>;
    assert.equal(sessionBody.client_key, 'ck_test_123');
    assert.equal(sessionBody.jwt, `jwt_${u}`);
    assert.equal(sessionBody.expires_in, 600);
    // The page names the JWKS URL the Crossmint console must point at when the
    // token cannot be verified.
    // The JWKS URL a person pastes into the vault's console is the public base,
    // not the loopback host this test calls the API on.
    assert.equal(sessionBody.jwks_url, 'https://review.bailey.test/.well-known/jwks.json');
    const health = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
    assert.equal(health.crossmint_jwks, false, 'no signing key is configured on this test deployment');
    assert.equal(sessionBody.enrolled, false, 'no passkey exists yet');

    // A card is not ready for payment until the person has a passkey: filing
    // without one is refused.
    const noPasskey = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_abc123', email: 'ada@example.com', country_code: 'ng' }),
    });
    assert.equal(noPasskey.status, 409);
    const noPasskeyBody = (await noPasskey.json()) as Record<string, any>;
    assert.equal(noPasskeyBody.error, 'approval_required');
    assert.equal(noPasskeyBody.next_action, 'create_passkey');
    assert.deepEqual(registered, [], 'nothing was registered with Crossmint');
    // The card link is not the passkey link: the card page cannot enrol one.
    const asked = await fetch(`${base}/crossmint/passkey/options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig }),
    });
    assert.equal(asked.status, 403);
    assert.equal(((await asked.json()) as Record<string, any>).error, 'forbidden');
    // The passkey link creates the passkey on the public base URL's domain.
    await enrollFromPasskeyLink(USER_REF);

    // A card is registered for Order Intents as its owner and filed with the
    // email and country it was registered under.
    const filed = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_abc123', email: 'ada@example.com', country_code: 'ng', language_code: 'en-GB' }),
    });
    assert.equal(filed.status, 200, await filed.clone().text());
    const filedBody = (await filed.json()) as Record<string, any>;
    assert.equal(filedBody.linked, true);
    assert.equal(filedBody.payment_method_id, 'pm_abc123');
    assert.deepEqual(filedBody.cards.map((card: { payment_method_id: string }) => card.payment_method_id), ['pm_abc123']);
    const stored = await db.crossmintCard(u);
    assert.equal(stored?.paymentMethodId, 'pm_abc123');
    assert.equal(stored?.email, 'ada@example.com');
    assert.equal(stored?.countryCode, 'NG');
    assert.deepEqual(registered.at(-1), { userRefHash: u, paymentMethodId: 'pm_abc123', email: 'ada@example.com', countryCode: 'NG', languageCode: 'en-GB' });

    // The card page reads the saved email and country back, so the person does
    // not type them again for their next card.
    const sessionAgain = await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`);
    const sessionAgainBody = (await sessionAgain.json()) as Record<string, any>;
    assert.equal(sessionAgainBody.email, 'ada@example.com');
    assert.equal(sessionAgainBody.country_code, 'NG');

    // An email and country are required: Crossmint cannot register a card without them.
    const noEmail = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_noemail' }),
    });
    assert.equal(noEmail.status, 400);

    // A payment method that belongs to someone else is refused by Crossmint and
    // never filed against this person.
    const someoneElse = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_someone_elses', email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(someoneElse.status, 404, await someoneElse.clone().text());
    assert.deepEqual((await db.crossmintCards(u)).map((card) => card.paymentMethodId), ['pm_abc123']);

    // A second card is kept beside the first and becomes the one to pay with next.
    const second = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_def456', email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as Record<string, any>;
    assert.deepEqual(secondBody.cards.map((card: { payment_method_id: string }) => card.payment_method_id), ['pm_def456', 'pm_abc123']);
    assert.equal((await db.crossmintCard(u))?.paymentMethodId, 'pm_def456');
    assert.deepEqual((await db.crossmintCards(u)).map((card) => card.paymentMethodId), ['pm_def456', 'pm_abc123']);

    // Picking the older card again makes it the default without losing the newer one.
    const picked = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_abc123', email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(picked.status, 200);
    assert.equal((await db.crossmintCard(u))?.paymentMethodId, 'pm_abc123');
    assert.deepEqual((await db.crossmintCards(u)).map((card) => card.paymentMethodId).sort(), ['pm_abc123', 'pm_def456']);

    // The developer API lists the same cards for the person.
    const listed = await call(`/v1/crossmint/cards?user_ref=${encodeURIComponent(USER_REF)}`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.linked, true);
    assert.equal(listed.body.payment_method_id, 'pm_abc123');
    assert.deepEqual(listed.body.cards.map((card: { payment_method_id: string }) => card.payment_method_id).sort(), ['pm_abc123', 'pm_def456']);

    // Crossmint's saved-card id is a UUID today; the page files it the same way.
    const uuidCard = '7c1e5a93-2d4b-4f68-a0c9-3b8e6d2f1a47';
    const filedUuid = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: uuidCard, email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(filedUuid.status, 200);
    const filedUuidBody = (await filedUuid.json()) as Record<string, any>;
    assert.equal(filedUuidBody.payment_method_id, uuidCard);
    assert.equal((await db.crossmintCard(u))?.paymentMethodId, uuidCard);

    // The developer API files a UUID card too, and registers it when given an email and country.
    const apiCard = await call('/v1/crossmint/cards', { user_ref: USER_REF, payment_method_id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' });
    assert.equal(apiCard.status, 200, JSON.stringify(apiCard.body));
    assert.equal(apiCard.body.payment_method_id, 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d');
    const apiRegistered = await call('/v1/crossmint/cards', {
      user_ref: USER_REF,
      payment_method_id: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      email: 'ada@example.com',
      country_code: 'NG',
    });
    assert.equal(apiRegistered.status, 200, JSON.stringify(apiRegistered.body));
    assert.deepEqual(registered.at(-1), { userRefHash: u, paymentMethodId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', email: 'ada@example.com', countryCode: 'NG' });

    // A link for another person, a tampered signature, or a missing signature is refused.
    const otherPerson = new URLSearchParams({ u: `u_${'b'.repeat(22)}`, until, sig });
    assert.equal((await fetch(`${base}/crossmint/session?${otherPerson.toString()}`)).status, 410);
    const tampered = new URLSearchParams({ u, until, sig: `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}` });
    assert.equal((await fetch(`${base}/crossmint/session?${tampered.toString()}`)).status, 410);
    assert.equal((await fetch(`${base}/crossmint/session?u=${u}`)).status, 410);
    const badCard = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'not-a-pm-id', email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(badCard.status, 400);

    // A card that is not in this person's vault is not filed or registered: the
    // vault's own list is the ownership record, not the id a page hands over.
    const beforeNotInVault = registered.length;
    const notInVault = await fetch(`${base}/crossmint/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_not_in_vault', email: 'ada@example.com', country_code: 'NG' }),
    });
    assert.equal(notInVault.status, 404, await notInVault.clone().text());
    assert.equal(((await notInVault.json()) as Record<string, any>).error, 'not_found');
    assert.equal(registered.length, beforeNotInVault, 'nothing was registered with Crossmint');
    assert.equal((await db.crossmintCards(u)).some((card) => card.paymentMethodId === 'pm_not_in_vault'), false);
  });

  it('fails closed when the vault cannot confirm a card belongs to the person, and files nothing', async () => {
    vaultListFails = true;
    try {
      const hash = db.userRefHash(USER_REF, userSalt);
      const filedBefore = (await db.crossmintCards(hash)).map((card) => card.paymentMethodId).sort();
      const refused = await call('/v1/crossmint/cards', {
        user_ref: USER_REF,
        payment_method_id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        email: 'ada@example.com',
        country_code: 'NG',
      });
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.equal(refused.body.error, 'rail_unavailable');
      assert.deepEqual(
        (await db.crossmintCards(hash)).map((card) => card.paymentMethodId).sort(),
        filedBefore,
        'nothing was filed while ownership could not be proven',
      );
      const before = registered.length;
      // The signed card page fails closed the same way: nothing registered, nothing linked.
      const status = await call(`/v1/vault/card?user_ref=${encodeURIComponent(USER_REF)}`);
      const link = new URL(String(status.body.page_url));
      const u = link.searchParams.get('u') ?? '';
      const until = link.searchParams.get('until') ?? '';
      const sig = link.searchParams.get('sig') ?? '';
      const pageRefused = await fetch(`${base}/crossmint/cards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_abc123', email: 'ada@example.com', country_code: 'NG' }),
      });
      assert.equal(pageRefused.status, 503, await pageRefused.clone().text());
      assert.equal(((await pageRefused.json()) as Record<string, any>).error, 'rail_unavailable');
      assert.equal(registered.length, before, 'nothing was registered with Crossmint');
    } finally {
      vaultListFails = false;
    }
  });

  it('mints a signed allowance link bound to its order intent, and reads the intent only for that link', async () => {
    startMode = 'verify';
    const orderId = await orderFor('crossmint-pages-verify-1');
    const started = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.status, 'awaiting_verification');
    assert.equal(started.body.order_intent_id, 'oi_1');
    const verificationUrl = String(started.body.verification_url);
    assert.match(verificationUrl, /\/crossmint\/verify\?/);
    assert.match(String(started.body.next_step), /Send this link to the person/);
    // This is the card-allowance page, never identity verification, and the
    // answer says which it is and where it stands.
    assert.equal(started.body.verification_kind, 'card_allowance');
    assert.equal(started.body.verification_state, 'pending');
    assert.match(String(started.body.next_step), /not their identity/i);
    assert.doesNotMatch(String(started.body.next_step), /verify their identity/i);
    const link = new URL(verificationUrl);
    const u = link.searchParams.get('u') ?? '';
    const intent = link.searchParams.get('intent') ?? '';
    const until = link.searchParams.get('until') ?? '';
    const sig = link.searchParams.get('sig') ?? '';
    assert.equal(intent, 'oi_1');
    assert.equal(readCrossmintVerifyLink({ secret: approvalSecret, userRefHash: u, orderIntentId: intent, until, sig }).ok, true);

    const read = await fetch(`${base}/crossmint/order-intents/${intent}?${new URLSearchParams({ u, until, sig }).toString()}`);
    assert.equal(read.status, 200);
    const body = (await read.json()) as Record<string, any>;
    assert.equal(body.order_intent.orderIntentId, 'oi_1');
    assert.equal(body.client_key, 'ck_test_123');
    assert.equal(body.jwt, `jwt_${u}`);
    assert.equal(body.jwks_url, 'https://review.bailey.test/.well-known/jwks.json');
    assert.deepEqual(seenIntents.at(-1), { userRefHash: u, orderIntentId: 'oi_1' });

    // The same signature does not open a different intent.
    const otherIntent = await fetch(`${base}/crossmint/order-intents/oi_2?${new URLSearchParams({ u, until, sig }).toString()}`);
    assert.equal(otherIntent.status, 410);
    // Nor does it open the intent for another person.
    const otherPerson = await fetch(`${base}/crossmint/order-intents/${intent}?${new URLSearchParams({ u: `u_${'b'.repeat(22)}`, until, sig }).toString()}`);
    assert.equal(otherPerson.status, 410);

    // Reading the payment again repeats the link and says to send it.
    const again = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'awaiting_verification');
    assert.equal(again.body.verification_url, verificationUrl);
    assert.match(String(again.body.next_step), /Send this link to the person/);
    // The order status carries the verification link and its state too.
    const status = await call(`/v1/orders/${orderId}`);
    assert.equal(status.status, 200);
    assert.equal(status.body.verification_url, verificationUrl);
    assert.equal(status.body.verification_kind, 'card_allowance');
    assert.equal(status.body.verification_state, 'pending');
  });

  it('lists the cards a person saved, lets them pick which pays next, and removes one', async () => {
    const person = 'photon:+2348000000777';
    const status = await call(`/v1/vault/card?user_ref=${encodeURIComponent(person)}`);
    assert.equal(status.status, 200, JSON.stringify(status.body));
    const link = new URL(String(status.body.page_url));
    const u = link.searchParams.get('u') ?? '';
    const until = link.searchParams.get('until') ?? '';
    const sig = link.searchParams.get('sig') ?? '';
    const session = (await (await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`)).json()) as Record<string, any>;
    assert.equal(session.enrolled, false);
    assert.deepEqual(session.cards, [], 'no cards saved yet');

    // A card is not ready until the person has a passkey; the passkey link creates it.
    await enrollFromPasskeyLink(person);

    const save = async (paymentMethodId: string, brand: string, last4: string, month: number, year: number, email = 'ada@example.com') => {
      const response = await fetch(`${base}/crossmint/cards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          u,
          until,
          sig,
          payment_method_id: paymentMethodId,
          email,
          country_code: 'NG',
          brand,
          last4,
          expiry_month: month,
          expiry_year: year,
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as Record<string, any>;
    };
    const sessionNow = async () => (await (await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`)).json()) as Record<string, any>;

    const first = await save('pm_card_one', 'visa', '4242', 12, 2028, 'one@example.com');
    assert.equal(first.cards[0].payment_method_id, 'pm_card_one');
    assert.equal(first.cards[0].brand, 'visa');
    assert.equal(first.cards[0].last4, '4242');
    assert.equal(first.cards[0].expiry_month, 12);
    assert.equal(first.cards[0].expiry_year, 2028);
    assert.equal(first.cards[0].default, true);
    await save('pm_card_two', 'mastercard', '4444', 6, 2029, 'two@example.com');

    // The page reads the list from the session: newest first, the default marked.
    const listed = (await (await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`)).json()) as Record<string, any>;
    assert.deepEqual(
      listed.cards.map((card: Record<string, any>) => [card.payment_method_id, card.brand, card.last4, card.default]),
      [
        ['pm_card_two', 'mastercard', '4444', true],
        ['pm_card_one', 'visa', '4242', false],
      ],
    );

    // The 3-dot menu's "Use for next order" makes the older card the one Bailey pays with.
    const picked = await fetch(`${base}/crossmint/cards/default`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_card_one' }),
    });
    assert.equal(picked.status, 200, await picked.clone().text());
    const pickedBody = (await picked.json()) as Record<string, any>;
    assert.equal(pickedBody.default_payment_method_id, 'pm_card_one');
    assert.deepEqual(
      pickedBody.cards.map((card: Record<string, any>) => [card.payment_method_id, card.default]),
      [
        ['pm_card_two', false],
        ['pm_card_one', true],
      ],
    );
    assert.equal((await db.crossmintCard(u))?.paymentMethodId, 'pm_card_one');
    // The chosen card brings its own email and country, not the previous default's.
    const pickedSession = await sessionNow();
    assert.equal(pickedSession.email, 'one@example.com');
    assert.equal(pickedSession.country_code, 'NG');
    const notMine = await fetch(`${base}/crossmint/cards/default`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_not_mine' }),
    });
    assert.equal(notMine.status, 404);

    // Removing the default card deletes it from the vault as its owner, and the
    // newest card left takes its place.
    const removed = await fetch(`${base}/crossmint/cards/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_card_one' }),
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const removedBody = (await removed.json()) as Record<string, any>;
    assert.equal(removedBody.removed, 'pm_card_one');
    assert.equal(removedBody.vault_removed, true);
    assert.equal(removedBody.default_payment_method_id, 'pm_card_two');
    assert.deepEqual(
      removedBody.cards.map((card: Record<string, any>) => [card.payment_method_id, card.default]),
      [['pm_card_two', true]],
    );
    assert.deepEqual(deleted.at(-1), { userRefHash: u, paymentMethodId: 'pm_card_one' });
    // The card that took over as default brings its own email with it.
    const afterRemoveSession = await sessionNow();
    assert.equal(afterRemoveSession.email, 'two@example.com');

    // Another person's card, or a card already gone, is not removed: nothing
    // changes and the vault is not asked.
    const callsBefore = deleted.length;
    const stranger = await fetch(`${base}/crossmint/cards/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_card_one' }),
    });
    assert.equal(stranger.status, 404);
    assert.equal(deleted.length, callsBefore);

    // Removing the last card leaves no default, and the session says so.
    const last = await fetch(`${base}/crossmint/cards/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_card_two' }),
    });
    assert.equal(last.status, 200, await last.clone().text());
    const lastBody = (await last.json()) as Record<string, any>;
    assert.deepEqual(lastBody.cards, []);
    assert.equal(lastBody.default_payment_method_id, null);
    assert.equal(await db.crossmintCard(u), null);
    const empty = (await (await fetch(`${base}/crossmint/session?${link.searchParams.toString()}`)).json()) as Record<string, any>;
    assert.deepEqual(empty.cards, []);

    // A tampered link cannot remove anything.
    const tampered = await fetch(`${base}/crossmint/cards/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig: `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`, payment_method_id: 'pm_card_two' }),
    });
    assert.equal(tampered.status, 410);

    // A vault that refuses to delete the card leaves it listed here: nothing is
    // unlinked while the vault still holds it, and the person can try again.
    await save('pm_unremovable', 'visa', '5555', 1, 2030, 'three@example.com');
    const refused = await fetch(`${base}/crossmint/cards/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ u, until, sig, payment_method_id: 'pm_unremovable' }),
    });
    assert.equal(refused.status, 503, await refused.clone().text());
    const keptSession = await sessionNow();
    assert.deepEqual(keptSession.cards.map((card: Record<string, any>) => card.payment_method_id), ['pm_unremovable']);
  });
});

describe('the Crossmint vault pages beside Agentcard credentials', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let server: ReturnType<typeof createApiServer>;
  let agentcardCalls = 0;

  // Agentcard is still configured on this deployment (the browser rail's own
  // credentials), but the Crossmint vault is the one that holds the card: the
  // add-card link must be Crossmint's page, never Agentcard's session page.
  const agentcardFetch = (async () => {
    agentcardCalls += 1;
    return new Response(JSON.stringify({ error: { message: 'Agentcard should not be asked for a card page when Crossmint is the vault' } }), { status: 500 });
  }) as typeof fetch;

  const crossmintAdapter = {
    id: 'crossmint',
    modes: ['handoff'],
    rails: ['card_vault'],
    allowlist: [],
    search: async () => ({ items: [], cached: false }),
    item: async () => ({}) as never,
    quote: async () => ({}) as never,
    startOrder: async () => ({ merchantOrderId: 'cm_1', url: 'https://shop.example/order/1' }),
    getStatus: async () => null,
    vault: {
      id: 'crossmint',
      enabled: true,
      clientKey: 'ck_test_123',
      userToken: async (userRefHash: string) => `jwt_${userRefHash}`,
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'payment_ready' }),
      merchantCheck: async () => 'supported',
      placeholder: async () => {
        throw new Error('not used in this test');
      },
      status: async () => 'pending',
    },
  } as unknown as MerchantAdapter;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-crossmint-beside-agentcard-'));
    db = new Store(path.join(directory, 'pages.db'));
    const developer = await db.registerDeveloper({ name: 'Crossmint beside Agentcard', testMode: true });
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(crossmintAdapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: new DisabledVault(),
      vaultSessions: new AgentcardVaultSessions('id', 'secret', agentcardFetch),
      web: {
        dir: directory,
        index: async () => Buffer.from('<!doctype html><html><body>app</body></html>'),
        asset: async () => null,
        typeOf: () => 'application/octet-stream',
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
    const response = await fetch(`${base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  it('hands out the Crossmint card page from vault_status and vault_link, not Agentcard’s session page', async () => {
    const status = await call(`/v1/vault/card?user_ref=${encodeURIComponent(USER_REF)}`);
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.vault, 'crossmint');
    assert.equal(status.body.linked, false);
    assert.match(String(status.body.page_url), /\/crossmint\/card\?/);
    const link = new URL(String(status.body.page_url));
    assert.equal(
      readCrossmintCardLink({
        secret: approvalSecret,
        userRefHash: link.searchParams.get('u') ?? '',
        until: link.searchParams.get('until') ?? '',
        sig: link.searchParams.get('sig') ?? '',
      }).ok,
      true,
    );
    const session = await call('/v1/vault/session', { user_ref: USER_REF });
    assert.equal(session.status, 200, JSON.stringify(session.body));
    assert.match(String(session.body.url), /\/crossmint\/card\?/);
    assert.equal(agentcardCalls, 0, 'Agentcard is not asked to open a vault session when Crossmint is the vault');
  });
});
