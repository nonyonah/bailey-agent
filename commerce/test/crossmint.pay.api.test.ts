/**
 * Paying a Crossmint store order through pay-vault: the billing details the
 * store's checkout asks for after the payment request, the quote answers that
 * carry them under other key names, and the one passkey approval that pays.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantContext } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import type { CardVault, CardVaultPurchase } from '../src/payments/vault.ts';
import type { CrossmintVault } from '../src/payments/crossmint.ts';
import { CrossmintAdapter } from '../src/merchants/crossmint/adapter.ts';
import { CrossmintCheckoutsClient, type CrossmintCheckoutRun } from '../src/merchants/crossmint/client.ts';

const userSalt = 'x'.repeat(32);
const approvalSecret = 'y'.repeat(40);
const USER_REF = 'photon:+2348000000000';
const naira = (value: string) => parseMoney(value, 'NGN');

const caps = {
  perOrder: naira('200000.00'),
  daily: naira('300000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

const DELIVERY = {
  type: 'address',
  address: {
    name: 'Ada Obi',
    phone: '+12125550199',
    street: '350 Fifth Avenue',
    city: 'New York',
    state: 'NY',
    country: 'US',
    email: 'ada@example.com',
  },
};

function paymentRun(requestId: string): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'awaiting_input',
    requiredAction: {
      requestId,
      request: {
        interaction: {
          kind: 'payment',
          purpose: 'checkout_payment',
          method: 'card',
          amount: {
            kind: 'exact',
            value: '42.50',
            currency: 'USD',
            breakdown: [{ kind: 'item', label: 'Travis Scott shoes / US9', quantity: '1', amount: '42.50' }],
          },
          merchant: { url: 'https://shop.example.com', name: 'Example Shop', countryCode: 'US' },
        },
      },
    },
  };
}

function billingRun(): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'awaiting_input',
    requiredAction: {
      requestId: 'req_billing',
      request: {
        interaction: {
          kind: 'form',
          fields: [
            { key: 'first_name', label: 'First name', required: true, input: { kind: 'text' } },
            { key: 'last_name', label: 'Last name', required: true, input: { kind: 'text' } },
            { key: 'postal', label: 'Postal code', required: true, input: { kind: 'text' } },
          ],
        },
      },
    },
  };
}

function succeededRun(): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'succeeded',
    result: {
      summary: 'Ordered one pair of shoes from Example Shop.',
      purchase: {
        kind: 'receipt_captured',
        receipt: { total: { amount: '42.50', currency: 'USD' }, merchantOrderId: 'EX-2001' },
      },
    },
  };
}

function otpRun(): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'awaiting_input',
    requiredAction: {
      requestId: 'req_otp',
      expiresAt: '2027-01-01T16:30:00.000Z',
      request: {
        question: 'Your bank sent a one-time verification code to your email for the $42.50 Example Shop payment. Please enter the 6-digit code.',
        expiresAt: '2027-01-01T16:30:00.000Z',
        interaction: {
          kind: 'form',
          fields: [
            {
              key: 'otp',
              label: 'Verification code sent to your email',
              required: true,
              handling: 'protected',
              input: { kind: 'text', placeholder: 'Code' },
            },
          ],
        },
      },
    },
  };
}

interface Recorded {
  method: string;
  path: string;
  body: any;
}

interface FixtureScript {
  /** What the run becomes after the payment request is answered. */
  onPayment?: (orderIntentId: string | undefined) => CrossmintCheckoutRun | null;
  /** What the run becomes after a form answer is accepted. */
  onForm?: (answers: Record<string, unknown>) => CrossmintCheckoutRun | null;
}

async function checkoutFixture(): Promise<{ origin: string; calls: Recorded[]; close: () => Promise<void>; script: FixtureScript }> {
  const calls: Recorded[] = [];
  const script: FixtureScript = {};
  let current: CrossmintCheckoutRun = paymentRun('req_pay1');
  const server: Server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const body = raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown);
      const path = request.url ?? '/';
      calls.push({ method: request.method ?? 'GET', path, body });
      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      if (request.method === 'POST' && path === '/browser-profiles') {
        json(200, { id: 'bp_1' });
        return;
      }
      if (request.method === 'POST' && path === '/') {
        current = paymentRun('req_pay1');
        json(200, { runId: 'run_1' });
        return;
      }
      if (request.method === 'GET' && path === '/run_1') {
        json(200, current);
        return;
      }
      if (request.method === 'POST' && path === '/run_1/messages') {
        const part = (body as { parts?: Array<{ response?: { kind?: string; orderIntentId?: string; answers?: Record<string, unknown> } }> })?.parts?.[0];
        const kind = part?.response?.kind;
        if (kind === 'payment') {
          current = script.onPayment?.(part?.response?.orderIntentId) ?? (part?.response?.orderIntentId === 'oi_2' ? succeededRun() : billingRun());
        } else if (kind === 'form') {
          current = script.onForm?.(part?.response?.answers ?? {}) ?? paymentRun('req_pay2');
        }
        json(200, { messageId: 'msg_1', status: 'accepted' });
        return;
      }
      json(404, { message: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    script,
  };
}

describe('paying a Crossmint store order through pay-vault', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let developerId: string;
  let fixture: { origin: string; calls: Recorded[]; close: () => Promise<void>; script: FixtureScript };
  let server: ReturnType<typeof createApiServer>;
  let vault: CardVault;
  let registry: AdapterRegistry;
  const prepared: Array<{ purchase: CardVaultPurchase; maxSpend: unknown; key: string }> = [];

  before(async () => {
    fixture = await checkoutFixture();
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-crossmint-pay-'));
    db = new Store(path.join(directory, 'pay.db'));
    const developer = await db.registerDeveloper({ name: 'Crossmint pay', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    let minted = 0;
    vault = {
      id: 'crossmint' as const,
      enabled: true,
      clientKey: 'ck_test',
      userToken: async () => 'jwt_test',
      merchantCheck: async () => 'supported',
      prepare: async (purchase: CardVaultPurchase, maxSpend: unknown, key: string) => {
        prepared.push({ purchase, maxSpend, key });
        minted += 1;
        return { transactionId: `oi_${minted}`, nextAction: 'payment_ready' };
      },
      placeholder: async () => {
        throw new Error('not used in this test');
      },
      status: async () => 'pending',
      listPaymentMethods: async () => [],
      readIntent: async (_userRefHash: string, orderIntentId: string) => ({
        orderIntentId,
        status: 'active',
        amount: { total: '42.50', spent: '0.00', reserved: '0.00', available: '42.50', currency: 'USD' },
        rails: [],
      }),
    } as unknown as CardVault;
    registry = new AdapterRegistry();
    registry.register(new CrossmintAdapter({
      client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: fixture.origin }),
      vault: vault as never,
      pollMs: 5,
      waitMs: 2_000,
    }));
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: vault as unknown as CardVault & CrossmintVault,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fixture.close();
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

  it('asks for the billing details the store’s checkout wants instead of failing the order, then pays on the same order once they arrive', async () => {
    const quoted = await call('/v1/quote', {
      item_id: 'crossmint:https://shop.example.com/products/travis-scott',
      quantity: 1,
      delivery: DELIVERY,
      user_ref: USER_REF,
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    assert.equal(quoted.body.total.amount, '42.50');
    assert.equal(quoted.body.total.currency, 'USD');

    const created = await call('/v1/orders', {
      quote_id: quoted.body.quote_id,
      idempotency_key: 'crossmint-billing-1',
      max_spend: { amount: '50.00', currency: 'USD' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orderId = String(created.body.order_id);
    const stored = await db.order(developerId, orderId);
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
    });

    // pay_card on a Crossmint order points at pay_with_vault instead of dead-ending.
    const card = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(card.status, 422, JSON.stringify(card.body));
    assert.equal(card.body.error, 'merchant_unsupported');
    assert.equal(card.body.next_action, 'pay_with_vault');
    assert.match(String(card.body.message), /pay_with_vault/);

    // The checkout pays the order intent and then asks for billing details.
    const asked = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal(asked.body.status, 'awaiting_input');
    // First and last name were answered from the delivery name; the postal code
    // the address did not carry is the one the store still asks for.
    assert.deepEqual(asked.body.missing_fields, ['postal']);
    assert.equal(asked.body.fields.length, 1);
    assert.match(String(asked.body.next_step), /quote the same link again/);
    assert.match(String(asked.body.next_step), /same order id/);
    assert.equal((await db.order(developerId, orderId)).status, 'awaiting_user', 'the order stays open, not failed');
    assert.equal(prepared[0]?.purchase.cardConsent?.order_id, orderId, 'the order passkey approval is the signed consent, so the card rail does not verify again');
    assert.deepEqual(prepared[0]?.purchase.cardConsent?.total, { currency: 'USD', units: 4250 });

    // Reading the payment again repeats the ask without failing the order.
    const read = await call(`/v1/orders/${orderId}/pay-vault`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'awaiting_input');
    assert.deepEqual(read.body.missing_fields, ['postal']);

    // A vault run the order could not store says so instead of pretending the
    // restart will find it.
    const originalSetVaultPayment = db.setVaultPayment.bind(db);
    (db as unknown as { setVaultPayment: unknown }).setVaultPayment = async () => {
      throw new Error('disk full');
    };
    try {
      const unsaved = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
      assert.equal(unsaved.status, 200, JSON.stringify(unsaved.body));
      assert.equal(unsaved.body.status, 'awaiting_input');
      assert.equal(unsaved.body.persisted, false);
      assert.match(String(unsaved.body.persistence_warning), /could not be saved/);
    } finally {
      (db as unknown as { setVaultPayment: unknown }).setVaultPayment = originalSetVaultPayment;
    }

    // A restarted process still knows the checkout ask and the details it wants:
    // the vault run state is kept on the order, not only in memory.
    const restarted = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: vault as unknown as CardVault & CrossmintVault,
    });
    await new Promise<void>((resolve) => restarted.listen(0, '127.0.0.1', resolve));
    try {
      const port = (restarted.address() as { port: number }).port;
      const reread = await fetch(`http://127.0.0.1:${port}/v1/orders/${orderId}/pay-vault`, { headers: { 'x-api-key': apiKey } });
      assert.equal(reread.status, 200, await reread.clone().text());
      const rereadBody = (await reread.json()) as Record<string, any>;
      assert.equal(rereadBody.status, 'awaiting_input');
      assert.deepEqual(rereadBody.missing_fields, ['postal']);
      assert.equal(rereadBody.fields.length, 1);
    } finally {
      await new Promise<void>((resolve) => restarted.close(() => resolve()));
    }

    // The person answers under their own name for the detail; the store's form still gets its key.
    const requoted = await call('/v1/quote', {
      item_id: 'crossmint:https://shop.example.com/products/travis-scott',
      quantity: 1,
      delivery: DELIVERY,
      user_ref: USER_REF,
      answers: { postal_code: '10001' },
    });
    assert.equal(requoted.status, 200, JSON.stringify(requoted.body));
    assert.equal(requoted.body.total.amount, '42.50');
    const formAnswer = fixture.calls.find((entry) => entry.path === '/run_1/messages' && entry.body?.parts?.[0]?.response?.kind === 'form');
    assert.deepEqual(formAnswer?.body.parts[0].response.answers, { first_name: 'Ada', last_name: 'Obi', postal: '10001' });

    // The same order is paid on the same checkout run; the payment step is answered again.
    const paid = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
    assert.equal(paid.body.merchant_order_ref, 'EX-2001');
    assert.equal(prepared.length, 2);
    assert.equal(prepared[1]?.purchase.cardConsent?.order_id, orderId);
    assert.equal(fixture.calls.filter((entry) => entry.method === 'POST' && entry.path === '/').length, 1, 'the same checkout run was reused');
    const placed = await db.order(developerId, orderId);
    assert.equal(placed.status, 'placed');
    assert.equal(placed.receipt, 'vault:EX-2001');
    assert.equal(placed.merchantOrderRef, 'EX-2001');
  });

  it('stops an order with no passkey approval at the approval step and never calls the vault', async () => {
    const before = prepared.length;
    const quoted = await call('/v1/quote', {
      item_id: 'crossmint:https://shop.example.com/products/travis-scott',
      quantity: 1,
      delivery: DELIVERY,
      user_ref: USER_REF,
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    const created = await call('/v1/orders', {
      quote_id: quoted.body.quote_id,
      idempotency_key: 'crossmint-unapproved-1',
      max_spend: { amount: '50.00', currency: 'USD' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orderId = String(created.body.order_id);
    assert.equal(created.body.approval_required, true);
    assert.match(String(created.body.approval_url), /\/approve\?order=/, 'the person approves the order with their passkey first');

    const refusedVault = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(refusedVault.status, 409, JSON.stringify(refusedVault.body));
    assert.equal(refusedVault.body.error, 'approval_required');
    assert.match(String(refusedVault.body.message), /approve this order with their passkey/);
    assert.match(String(refusedVault.body.approval_url), /\/approve\?order=/);
    assert.equal(prepared.length, before, 'the vault was never asked to prepare a card for an unapproved order');

    const refusedCard = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(refusedCard.status, 409, JSON.stringify(refusedCard.body));
    assert.equal(refusedCard.body.error, 'approval_required');
    assert.match(String(refusedCard.body.approval_url), /\/approve\?order=/);
    assert.equal(prepared.length, before, 'no card allowance or consent was minted');

    const stored = await db.order(developerId, orderId);
    assert.equal(stored.status, 'awaiting_user');
    assert.equal(stored.approval, null);
  });

  it('keeps the order open when the bank asks for a one-time code, sends a page for it, and finishes the same order once the code is entered', async () => {
    fixture.script.onPayment = () => otpRun();
    fixture.script.onForm = (answers) => {
      const otp = answers.otp as { protectedInputId?: string } | undefined;
      return otp?.protectedInputId === 'pi_1' ? succeededRun() : otpRun();
    };
    try {
      const quoted = await call('/v1/quote', {
        item_id: 'crossmint:https://shop.example.com/products/otp-shoes',
        quantity: 1,
        delivery: DELIVERY,
        user_ref: USER_REF,
      });
      assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
      assert.equal(quoted.body.total.amount, '42.50');
      const created = await call('/v1/orders', {
        quote_id: quoted.body.quote_id,
        idempotency_key: 'crossmint-code-1',
        max_spend: { amount: '50.00', currency: 'USD' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });

      // The card payment is submitted, the store's bank asks for a one-time
      // code, and the order stays open instead of failing.
      const asked = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal(asked.body.status, 'awaiting_verification', JSON.stringify(asked.body));
      assert.equal(asked.body.verification_kind, 'one_time_code');
      assert.equal(asked.body.verification_state, 'pending');
      assert.equal(asked.body.request_id, 'req_otp');
      assert.equal(asked.body.run_id, 'run_1');
      assert.match(String(asked.body.question), /one-time verification code/);
      assert.match(String(asked.body.verification_url), /\/crossmint\/code\?/);
      assert.match(String(asked.body.next_step), /one-time code/);
      assert.match(String(asked.body.next_step), /nothing is charged twice/);
      assert.equal((await db.order(developerId, orderId)).status, 'awaiting_user', 'the order stays open while the code waits');
      const codeUrl = new URL(String(asked.body.verification_url));
      const codeQuery = codeUrl.search.slice(1);

      // The page reads the open question and gets the vault's own client key and user token.
      const page = await fetch(`${base}/crossmint/code/request?${codeQuery}`, { headers: { accept: 'application/json' } });
      assert.equal(page.status, 200, await page.clone().text());
      const pageBody = (await page.json()) as Record<string, any>;
      assert.equal(pageBody.client_key, 'ck_test');
      assert.equal(pageBody.jwt, 'jwt_test');
      assert.equal(pageBody.state, 'pending');
      assert.equal(pageBody.request_id, undefined, 'the request id stays in the signed link');
      assert.deepEqual(pageBody.protected_keys, ['otp']);
      assert.deepEqual(pageBody.fields, [
        {
          key: 'otp',
          label: 'Verification code sent to your email',
          required: true,
          handling: 'protected',
          input: { kind: 'text', placeholder: 'Code' },
        },
      ]);

      // A tampered link opens nothing.
      const tampered = new URLSearchParams(codeQuery);
      tampered.set('sig', '0'.repeat(40));
      const refused = await fetch(`${base}/crossmint/code/request?${tampered.toString()}`, { headers: { accept: 'application/json' } });
      assert.equal(refused.status, 410, await refused.clone().text());

      // A plain code is not an answer: only Crossmint's own reference is.
      const messagesBefore = fixture.calls.filter((entry) => entry.path === '/run_1/messages').length;
      const plain = await fetch(`${base}/crossmint/code/submit?${codeQuery}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ request_id: 'req_otp', answers: { otp: '123456' } }),
      });
      assert.equal(plain.status, 400, await plain.clone().text());
      assert.equal(fixture.calls.filter((entry) => entry.path === '/run_1/messages').length, messagesBefore, 'nothing was sent for a plain code');

      // The code itself never reaches Bailey: only the reference Crossmint gave the page does.
      const submitted = await fetch(`${base}/crossmint/code/submit?${codeQuery}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ request_id: 'req_otp', answers: { otp: { protectedInputId: 'pi_1' } } }),
      });
      assert.equal(submitted.status, 200, await submitted.clone().text());
      const answer = fixture.calls.find((entry) => entry.path === '/run_1/messages' && entry.body?.parts?.[0]?.response?.answers?.otp !== undefined);
      assert.deepEqual(answer?.body.parts[0].response, { kind: 'form', answers: { otp: { protectedInputId: 'pi_1' } } });

      // Reading the order again finishes it on the same checkout run.
      const paid = await call(`/v1/orders/${orderId}/pay-vault`, { user_ref: USER_REF });
      assert.equal(paid.status, 200, JSON.stringify(paid.body));
      assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
      assert.equal(paid.body.merchant_order_ref, 'EX-2001');
      const placed = await db.order(developerId, orderId);
      assert.equal(placed.status, 'placed');
      assert.equal(placed.receipt, 'vault:EX-2001');
      assert.equal(placed.merchantOrderRef, 'EX-2001');
    } finally {
      delete fixture.script.onPayment;
      delete fixture.script.onForm;
    }
  });
});
