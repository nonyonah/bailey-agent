/**
 * The vault's checkout authorizations, as the API states them.
 *
 * A store's own processor request is paused and handed to Agentcard, which turns
 * it into an approval the person gives with their passkey. These tests hold the
 * client to the shapes the live API answered with: which request it matches, what
 * it posts, and what a refusal is called.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentcardVaultCheckouts,
  recognizerFor,
  vaultCheckoutsFromEnv,
  type CheckoutRecognizer,
} from '../src/payments/vaultcheckout.ts';
import { CommerceError } from '../src/core/errors.ts';

const RECOGNIZERS = [
  { psp: 'stripe', match: '/v1/payment_intents', hosts: ['^api\\.stripe\\.com$'] },
  { psp: 'shopify', match: '/checkouts/[^/]+/payments', hosts: ['^[a-z0-9-]+\\.myshopify\\.com$'] },
  { psp: 'broken', match: '([', hosts: [] },
  { psp: 'nameless' },
];

interface Call {
  readonly url: string;
  readonly method: string;
  readonly body: string | null;
}

/** A stand-in for Agentcard: it answers the four calls the client makes, and counts them. */
function agentcard(options: {
  recognizers?: unknown;
  create?: unknown;
  read?: unknown;
  fail?: { on: 'recognizers' | 'create' | 'read'; status: number; body: unknown };
} = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body === undefined || init.body === null ? null : String(init.body);
    calls.push({ url, method, body });
    const respond = (status: number, payload: unknown) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
    if (url.endsWith('/oauth/token')) return respond(200, { access_token: 'plat-token', expires_in: 3600 });
    const failing = options.fail;
    if (url.endsWith('/checkout/recognizers')) {
      if (failing?.on === 'recognizers') return respond(failing.status, failing.body);
      return respond(200, options.recognizers ?? RECOGNIZERS);
    }
    if (method === 'POST' && url.endsWith('/checkout/authorizations')) {
      if (failing?.on === 'create') return respond(failing.status, failing.body);
      return respond(201, options.create ?? {
        id: 'coa_123',
        status: 'awaiting_approval',
        approvalUrl: 'https://vault.agentcard.sh/approve/coa_123',
        expiresAt: '2026-12-15T12:40:00.000Z',
        psp: 'stripe',
        mode: 'approve',
        amount: 1_669_900,
        currency: 'ngn',
        amount_display: '₦16,699.00',
      });
    }
    if (method === 'GET' && url.includes('/checkout/authorizations/')) {
      if (failing?.on === 'read') return respond(failing.status, failing.body);
      return respond(200, options.read ?? {
        id: 'coa_123',
        status: 'approved',
        psp: 'stripe',
        amount: 1_669_900,
        currency: 'ngn',
        amount_display: '₦16,699.00',
        charged_amount: 1_669_900,
        charged_kind: 'exact',
        response: {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Stripe-Version': '2024-06-20' },
          body: '{"ok":true,"ref":"ch_1"}',
        },
      });
    }
    return respond(404, { error: { code: 'not_found', message: `no route for ${method} ${url}` } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const client = (options: Parameters<typeof agentcard>[0] = {}) => {
  const fake = agentcard(options);
  return { ...fake, vault: new AgentcardVaultCheckouts('client-id', 'client-secret', fake.fetchImpl) };
};

/** The refusal a call throws, for reading its code. */
async function refusalOf(call: Promise<unknown>): Promise<CommerceError> {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof CommerceError, `expected a CommerceError, got ${String(error)}`);
    return error;
  }
  assert.fail('the call was expected to throw');
}

describe('matching a captured request to the processor the vault can pause', () => {
  it('reads the recognizers the API lists and tests them against host and path', async () => {
    const { vault } = client();
    const recognizers = await vault.recognizers();
    assert.deepEqual(recognizers.map((entry) => entry.psp), ['stripe', 'shopify'], 'an unparseable match is skipped');
    const stripe = recognizers[0] as CheckoutRecognizer;
    assert.ok(stripe.pattern instanceof RegExp);
    assert.equal(stripe.hosts.length, 1);

    assert.equal(recognizerFor(recognizers, 'https://api.stripe.com/v1/payment_intents')?.psp, 'stripe');
    assert.equal(recognizerFor(recognizers, 'https://acme.myshopify.com/checkouts/abc/payments')?.psp, 'shopify');
    // The scheme is not part of the pattern, and neither is the query.
    assert.equal(recognizerFor(recognizers, 'http://api.stripe.com/v1/payment_intents?key=1')?.psp, 'stripe');
  });

  it('recognises nothing for a processor it has no rule for, or a URL that is not one', async () => {
    const { vault } = client();
    const recognizers = await vault.recognizers();
    // Paystack is not among them: a checkout paid through it cannot be paused.
    assert.equal(recognizerFor(recognizers, 'https://api.paystack.co/charge'), null);
    assert.equal(recognizerFor(recognizers, 'not a url'), null);
  });

  it('asks for the recognizers once and keeps them', async () => {
    const { vault, calls } = client();
    await vault.recognizers();
    await vault.recognizers();
    assert.equal(calls.filter((call) => call.url.endsWith('/checkout/recognizers')).length, 1);
    assert.equal(calls[0]?.url, 'https://api.agentcard.sh/api/v2/oauth/token');
    assert.equal(calls[1]?.url, 'https://api.agentcard.sh/api/v2/checkout/recognizers');
  });
});

describe('pausing one processor request for approval', () => {
  it('posts the store, the amount and the request exactly as it was captured', async () => {
    const { vault, calls } = client();
    const authorization = await vault.create({
      user: 'usr_abc',
      merchant: 'Supermart NG',
      checkoutOrigin: 'https://www.supermart.ng',
      amount: 1_669_900,
      currency: 'ngn',
      psp: 'stripe',
      request: {
        url: 'https://api.stripe.com/v1/payment_intents',
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://www.supermart.ng' },
        body: 'card[number]=4242424242424242&amount=1669900',
      },
      lineItems: [{ title: 'Indomie Instant Noodles Chicken 70 g x40', quantity: 1, unitAmount: 1_669_900 }],
    });

    assert.equal(authorization.id, 'coa_123');
    assert.equal(authorization.status, 'awaiting_approval');
    assert.equal(authorization.approvalUrl, 'https://vault.agentcard.sh/approve/coa_123');
    assert.equal(authorization.amountDisplay, '₦16,699.00');

    const posted = calls.find((call) => call.method === 'POST' && call.url.endsWith('/checkout/authorizations'));
    assert.ok(posted, 'the authorization was created');
    const body = JSON.parse(String(posted.body)) as Record<string, any>;
    assert.equal(body.user, 'usr_abc');
    assert.equal(body.merchant, 'Supermart NG');
    assert.equal(body.checkout_origin, 'https://www.supermart.ng');
    assert.equal(body.psp, 'stripe');
    assert.equal(body.amount, 1_669_900);
    assert.equal(body.currency, 'ngn');
    assert.equal(body.request.url, 'https://api.stripe.com/v1/payment_intents');
    assert.equal(body.request.method, 'POST');
    assert.equal(body.request.headers.origin, 'https://www.supermart.ng');
    assert.match(String(body.request.body), /card%5Bnumber%5D=4242424242424242|card\[number\]=4242424242424242/);
    assert.deepEqual(body.line_items, [
      { title: 'Indomie Instant Noodles Chicken 70 g x40', quantity: 1, unit_amount: 1_669_900 },
    ]);
  });

  it('leaves out the amount and items when the order states none', async () => {
    const { vault, calls } = client();
    await vault.create({
      user: 'usr_abc',
      merchant: 'Supermart NG',
      checkoutOrigin: 'https://www.supermart.ng',
      psp: 'stripe',
      request: { url: 'https://api.stripe.com/v1/payment_intents', method: 'POST', headers: {} },
    });
    const posted = calls.find((call) => call.method === 'POST' && call.url.endsWith('/checkout/authorizations'));
    const body = JSON.parse(String(posted?.body)) as Record<string, any>;
    assert.equal('amount' in body, false);
    assert.equal('currency' in body, false);
    assert.equal('line_items' in body, false);
    assert.equal('body' in body.request, false, 'a request with no body says nothing rather than empty');
  });

  it('reads the processor answer back with its headers in one case', async () => {
    const { vault, calls } = client();
    const authorization = await vault.read('coa_123');
    assert.equal(authorization.status, 'approved');
    assert.equal(authorization.chargedAmount, 1_669_900);
    assert.equal(authorization.chargedKind, 'exact');
    assert.equal(authorization.response?.status, 200);
    assert.equal(authorization.response?.body, '{"ok":true,"ref":"ch_1"}');
    assert.deepEqual(authorization.response?.headers, {
      'content-type': 'application/json',
      'stripe-version': '2024-06-20',
    });
    assert.equal(calls.at(-1)?.url, 'https://api.agentcard.sh/api/v2/checkout/authorizations/coa_123');
  });

  it('states a refusal as the kind of refusal it was', async () => {
    const refused = async (status: number, body: unknown, on: 'create' | 'read' = 'create') =>
      refusalOf(client({ fail: { on, status, body } }).vault.create({
        user: 'usr_abc',
        merchant: 'Supermart NG',
        checkoutOrigin: 'https://www.supermart.ng',
        psp: 'stripe',
        request: { url: 'https://api.stripe.com/v1/payment_intents', method: 'POST', headers: {} },
      }));

    const blocked = await refused(403, { error: { code: 'merchant_denied', message: 'this store is blocked' } });
    assert.equal(blocked.code, 'merchant_blocked');
    assert.equal(blocked.details.vault, 'agentcard');

    const capped = await refused(403, { error: { code: 'spend_cap_exceeded', message: 'over the card limit' } });
    assert.equal(capped.code, 'spend_cap');

    const unknown = await refused(404, { error: { code: 'user_not_found', message: 'no card' } });
    assert.equal(unknown.code, 'not_found');

    const conflicted = await refused(409, { error: { code: 'already_decided', message: 'answered already' } });
    assert.equal(conflicted.code, 'conflict');

    const invalid = await refused(400, { error: { code: 'bad_request', message: 'no psp' } });
    assert.equal(invalid.code, 'invalid_input');

    const down = await refused(503, { error: { code: 'unavailable', message: 'try again' } });
    assert.equal(down.code, 'rail_unavailable');
  });

  it('exists only where Agentcard credentials do', () => {
    assert.equal(vaultCheckoutsFromEnv({}), null);
    assert.equal(vaultCheckoutsFromEnv({ AGENTCARD_CLIENT_ID: 'id' }), null);
    const made = vaultCheckoutsFromEnv({ AGENTCARD_CLIENT_ID: 'id', AGENTCARD_CLIENT_SECRET: 'secret' });
    assert.ok(made instanceof AgentcardVaultCheckouts);
    assert.equal(vaultCheckoutsFromEnv({ AGENTCARD_CLIENT_ID: '', AGENTCARD_CLIENT_SECRET: '' }), null);
  });
});
