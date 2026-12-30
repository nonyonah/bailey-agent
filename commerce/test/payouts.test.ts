/**
 * Paying a merchant's account, and the one API route that does it.
 *
 * The direction matters: a charge asks a person to pay us, a payout moves our
 * own balance to somebody else, so the assertions are about the amount we send
 * (the order's, never the page's), the reference that makes a retry the same
 * payout, and the codes that mean a processor is holding the money rather than
 * having sent it.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FlutterwavePayout, PaystackPayout, payoutFromEnv } from '../src/payments/rails.ts';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { TEST_ENV, stubHttp } from './fixtures/processors.ts';
import type { PayoutRail, PayoutRequest, PayoutResult, PayoutOutcome } from '../src/payments/rails.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const CAPS = {
  perOrder: naira('50000.00'),
  daily: naira('200000.00'),
  weekly: naira('1000000.00'),
  monthly: naira('2000000.00'),
};
const request = {
  bank: '090175',
  accountNumber: '0690000032',
  accountName: 'Supermart Ltd',
  amount: naira('16699.00'),
  reference: 'payout_ord_000000000000000000000001',
  reason: 'supermart Indomie',
};

const PAYSTACK_RECIPIENT = { status: 200, body: { status: true, data: { recipient_code: 'RCP_abc123', details: {} } } };
const PAYSTACK_TRANSFER = { status: 200, body: { status: true, data: { id: 778, status: 'success', reference: 'payout_ord_000000000000000000000001' } } };

describe('paystack payouts', () => {
  it('creates the recipient, sends the approved amount, and reads it as paid', async () => {
    const { http, calls } = stubHttp([PAYSTACK_RECIPIENT, PAYSTACK_TRANSFER]);
    const rail = new PaystackPayout({ env: TEST_ENV, http });
    const result = await rail.pay(request);

    assert.equal(result.status, 'paid');
    assert.equal(result.id, '778');
    assert.equal(result.needsOtp, false);
    assert.equal(calls[0]?.url, 'https://api.paystack.co/transferrecipient');
    assert.equal((calls[0]?.body as any).account_number, '0690000032');
    assert.equal((calls[0]?.body as any).bank_code, '090175');
    assert.equal(calls[1]?.url, 'https://api.paystack.co/transfer');
    // The amount is the order's, in kobo, and the reference is ours.
    assert.equal((calls[1]?.body as any).amount, 1_669_900);
    assert.equal((calls[1]?.body as any).reference, request.reference);
    assert.equal((calls[1]?.body as any).source, 'balance');
  });

  it('reads a transfer the processor holds for a code as pending, not paid', async () => {
    const held = { status: 200, body: { status: true, data: { id: 779, status: 'otp', transfer_code: 'TRF_x' } } };
    const rail = new PaystackPayout({ env: TEST_ENV, http: stubHttp([PAYSTACK_RECIPIENT, held]).http });
    const result = await rail.pay(request);
    assert.equal(result.status, 'pending');
    assert.equal(result.needsOtp, true);
  });

  it('refuses when the processor will not create the recipient', async () => {
    const refused = { status: 400, body: { status: false, message: 'Cannot resolve account' } };
    const rail = new PaystackPayout({ env: TEST_ENV, http: stubHttp([refused]).http });
    await assert.rejects(
      () => rail.pay(request),
      (error: unknown) => error instanceof CommerceError && error.code === 'rail_unavailable' && /Cannot resolve account/.test(error.message),
    );
  });

  it('refuses an account number that is not ten digits before calling anyone', async () => {
    const { http, calls } = stubHttp([PAYSTACK_RECIPIENT]);
    await assert.rejects(
      () => new PaystackPayout({ env: TEST_ENV, http }).pay({ ...request, accountNumber: '12345' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
    assert.equal(calls.length, 0);
  });

  it('refuses to pay anything but naira', async () => {
    await assert.rejects(
      () => new PaystackPayout({ env: TEST_ENV, http: stubHttp([]).http }).pay({ ...request, amount: { currency: 'USD', units: 100 } }),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
  });

  it('refuses a live key, the same as the collecting rails do', async () => {
    const rail = new PaystackPayout({ env: { PAYSTACK_SECRET_KEY: 'sk_live_abcdef' }, http: stubHttp([]).http });
    await assert.rejects(
      () => rail.pay(request),
      (error: unknown) => error instanceof CommerceError && error.code === 'rail_unavailable',
    );
  });

  it('reads the transfer status back by id', async () => {
    const rail = new PaystackPayout({ env: TEST_ENV, http: stubHttp([{ status: 200, body: { status: true, data: { status: 'success' } } }]).http });
    assert.equal(await rail.status('778'), 'paid');
  });

  it('verifies a transfer by the reference it was sent with, for a claim with no id', async () => {
    const { http, calls } = stubHttp([{ status: 200, body: { status: true, data: { id: 860, status: 'success', reference: request.reference } } }]);
    const rail = new PaystackPayout({ env: TEST_ENV, http });
    assert.equal(await rail.statusByReference(request.reference), 'paid');
    assert.equal(calls[0]?.url, `https://api.paystack.co/transfer/verify/${request.reference}`);
    const missing = new PaystackPayout({ env: TEST_ENV, http: stubHttp([{ status: 404, body: { status: false, message: 'Transfer not found' } }]).http });
    assert.equal(await missing.statusByReference(request.reference), 'unknown');
  });
});

describe('flutterwave payouts', () => {
  const sent = { status: 200, body: { status: 'success', message: 'Transfer has been queued', data: { id: 4242, status: 'NEW', reference: request.reference } } };

  it('sends the transfer with the merchant’s own bank and reads a queued one as pending', async () => {
    const { http, calls } = stubHttp([sent]);
    const result = await new FlutterwavePayout({ env: TEST_ENV, http }).pay(request);
    assert.equal(result.status, 'pending');
    assert.equal(result.id, '4242');
    assert.equal(calls[0]?.url, 'https://api.flutterwave.com/v3/transfers');
    const body = calls[0]?.body as any;
    assert.equal(body.account_bank, '090175');
    assert.equal(body.account_number, '0690000032');
    // Naira as a decimal string, which is the only shape Flutterwave takes.
    assert.equal(body.amount, '16699.00');
    assert.equal(body.reference, request.reference);
    assert.equal(body.currency, 'NGN');
  });

  it('turns a whitelisting refusal into a rail fault with the processor’s words', async () => {
    const blocked = { status: 400, body: { status: 'error', message: 'Please enable IP Whitelisting to access this service' } };
    await assert.rejects(
      () => new FlutterwavePayout({ env: TEST_ENV, http: stubHttp([blocked]).http }).pay(request),
      (error: unknown) => error instanceof CommerceError && error.code === 'rail_unavailable' && /IP Whitelisting/.test(error.message),
    );
  });

  it('finds a transfer by the reference it was sent with, for a claim with no id', async () => {
    const list = { status: 200, body: { status: 'success', data: [{ id: 4244, status: 'SUCCESSFUL', reference: request.reference }] } };
    const { http, calls } = stubHttp([list]);
    assert.equal(await new FlutterwavePayout({ env: TEST_ENV, http }).statusByReference(request.reference), 'paid');
    assert.equal(calls[0]?.url, `https://api.flutterwave.com/v3/transfers?reference=${request.reference}`);
    const none = { status: 200, body: { status: 'success', data: [] } };
    assert.equal(await new FlutterwavePayout({ env: TEST_ENV, http: stubHttp([none]).http }).statusByReference(request.reference), 'unknown');
  });

  it('reads a finished transfer as paid', async () => {
    const done = { status: 200, body: { status: 'success', data: { id: 4243, status: 'SUCCESSFUL' } } };
    const result = await new FlutterwavePayout({ env: TEST_ENV, http: stubHttp([done]).http }).pay(request);
    assert.equal(result.status, 'paid');
  });
});

describe('choosing the payout rail', () => {
  it('is off unless an operator names one or sets a key', () => {
    assert.equal(payoutFromEnv({}), null);
    assert.equal(payoutFromEnv({ COMMERCE_PAYOUT_RAIL: 'paystack' })?.id, 'paystack');
    assert.equal(payoutFromEnv({ COMMERCE_PAYOUT_RAIL: 'flutterwave' })?.id, 'flutterwave');
    assert.equal(payoutFromEnv({ COMMERCE_PAYOUT_RAIL: 'nonsense' }), null);
    assert.equal(payoutFromEnv({ FLUTTERWAVE_SECRET_KEY: TEST_ENV.FLUTTERWAVE_SECRET_KEY })?.id, 'flutterwave');
    assert.equal(payoutFromEnv({ PAYSTACK_SECRET_KEY: TEST_ENV.PAYSTACK_SECRET_KEY })?.id, 'paystack');
  });
});

class FakePayout implements PayoutRail {
  id: 'paystack' | 'flutterwave' = 'flutterwave';
  readonly paid: PayoutRequest[] = [];
  statusCalls = 0;
  /** A promise the test releases, to hold a payout in flight while another call arrives. */
  gate: Promise<void> | null = null;
  /** Runs inside pay(), before it answers: lets a test see the order mid-flight. */
  during: (() => Promise<void> | void) | null = null;
  /** When set, pay() throws it instead of answering. */
  failWith: Error | null = null;
  /** What the rail answers when asked about a payout by its reference. */
  byReference: PayoutOutcome | null = null;
  referenceCalls = 0;
  result: PayoutResult = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };

  async pay(request: PayoutRequest): Promise<PayoutResult> {
    this.paid.push(request);
    if (this.during) await this.during();
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    return { ...this.result, reference: request.reference };
  }

  async status(_id: string): Promise<PayoutOutcome> {
    this.statusCalls += 1;
    return this.result.status;
  }

  async statusByReference(_reference: string): Promise<PayoutOutcome> {
    this.referenceCalls += 1;
    return this.byReference ?? 'unknown';
  }
}

let api: { base: string; key: string; close(): Promise<void> };
let store: Store;
let payout: FakePayout;
let orderId: string;

before(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-payout-'));
  store = new Store(path.join(directory, 'payout.db'));
  const developer = await store.registerDeveloper({ name: 'payout', testMode: true });
  payout = new FakePayout();
  const server: Server = createApiServer({
    store,
    registry: new AdapterRegistry(),
    payout,
    userSalt: 'payout-salt-0123456789abcdef012345',
    approvalSecret: 'a'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => CAPS,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const created = await store.createOrder({
    developerId: developer.id,
    merchant: 'jumia',
    quoteId: `qte_${'a'.repeat(24)}`,
    termsHash: 'terms-1',
    title: 'Indomie Instant Noodles Chicken 70 g x40',
    quantity: 1,
    total: naira('16699.00'),
    maxSpend: naira('20000.00'),
    userRefHash: store.userRefHash('buyer-1', 'payout-salt-0123456789abcdef012345'),
    idempotencyKey: 'payout-order-1',
  }, CAPS);
  orderId = created.id;
  // An order takes approval only once it is waiting on the person.
  await store.recordEvent(developer.id, orderId, { type: 'approval_opened', actor: 'system' });
  await store.recordEvent(developer.id, orderId, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'challenge-1', verifiedAt: Date.now(), termsHash: 'terms-1' },
  });
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
});

const pay = (body: Record<string, unknown>) =>
  fetch(`${api.base}/v1/orders/${orderId}/pay-transfer`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify({ user_ref: 'buyer-1', ...body }),
  });

/** A fresh approved order waiting on its transfer, for tests that need their own. */
async function approvedOrder(key: string): Promise<string> {
  const developer = (await store.developerByKey(api.key))!;
  const created = await store.createOrder({
    developerId: developer.id,
    merchant: 'jumia',
    quoteId: `qte_${key.padEnd(24, '0').slice(0, 24)}`,
    termsHash: `terms-${key}`,
    title: 'Indomie Instant Noodles Chicken 70 g x40',
    quantity: 1,
    total: naira('16699.00'),
    maxSpend: naira('20000.00'),
    userRefHash: store.userRefHash('buyer-1', 'payout-salt-0123456789abcdef012345'),
    idempotencyKey: `payout-order-${key}`,
  }, CAPS);
  await store.recordEvent(developer.id, created.id, { type: 'approval_opened', actor: 'system' });
  await store.recordEvent(developer.id, created.id, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: `challenge-${key}`, verifiedAt: Date.now(), termsHash: `terms-${key}` },
  });
  return created.id;
}

describe('paying an approved order’s transfer instruction', () => {
  it('pays exactly the order’s total and records the receipt', async () => {
    const answered = await pay({ bank_code: '090175', account_number: '0690000032', account_name: 'Supermart Ltd' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 200);
    assert.equal(body.status, 'paid');
    assert.equal(body.transfer.rail, 'flutterwave');
    assert.equal(body.transfer.needs_otp, false);
    const sent = payout.paid.at(-1);
    // The amount is the approved total, never one the page stated afterwards.
    assert.deepEqual(sent?.amount, { currency: 'NGN', units: 1_669_900 });
    assert.equal(sent?.reference, `payout_${orderId}`);
    const after = await store.order(api.key ? (await store.developerByKey(api.key))!.id : '', orderId);
    assert.equal(after.status, 'paid');
    assert.equal(after.receipt, 'transfer:4242');
  });

  it('refuses a bank code it cannot pay to, before the rail is called', async () => {
    const before = payout.paid.length;
    const answered = await pay({ bank_code: 'Supermart', account_number: '0690000032' });
    assert.equal(answered.status, 400);
    assert.equal(payout.paid.length, before);
  });

  it('refuses an account number that is not ten digits', async () => {
    const answered = await pay({ bank_code: '090175', account_number: '069000003' });
    assert.equal(answered.status, 400);
  });

  it('refuses to pay an order twice', async () => {
    const answered = await pay({ bank_code: '090175', account_number: '0690000032' });
    assert.equal(answered.status, 409);
  });

  it('keeps a held transfer pending, verifies it with the rail, and only then marks the order paid', async () => {
    const id = await approvedOrder('held1');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032', account_name: 'Supermart Ltd' };
    payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9001', status: 'pending', needsOtp: true };
    const sent = payout.paid.length;
    try {
      const held = await send(details);
      const heldBody = (await held.json()) as Record<string, any>;
      assert.equal(held.status, 200, JSON.stringify(heldBody));
      assert.equal(heldBody.status, 'pending');
      assert.equal(heldBody.transfer.needs_otp, true);
      assert.equal(heldBody.transfer.transfer_id, '9001');
      assert.match(String(heldBody.next_step), /one-time code/);
      assert.equal(payout.paid.length, sent + 1, 'one payout was sent');
      const waiting = await store.order(developer.id, id);
      assert.equal(waiting.status, 'awaiting_user', 'a held transfer is not paid');
      assert.equal(waiting.receipt, null);
      assert.equal(waiting.payout?.status, 'pending');
      assert.equal(waiting.payout?.id, '9001');

      // Asking again does not send another payout: the rail is asked what became of it.
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9001', status: 'pending', needsOtp: false };
      const still = await send(details);
      const stillBody = (await still.json()) as Record<string, any>;
      assert.equal(still.status, 200);
      assert.equal(stillBody.status, 'pending');
      assert.equal(payout.paid.length, sent + 1, 'verification never sends a second payout');

      // A different account for the same order is refused outright.
      const otherAccount = await send({ bank_code: '090175', account_number: '0690000099' });
      assert.equal(otherAccount.status, 409);
      assert.equal(payout.paid.length, sent + 1);

      // The rail confirms: the order becomes paid, and a further call is refused.
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9001', status: 'paid', needsOtp: false };
      const confirmed = await send(details);
      const confirmedBody = (await confirmed.json()) as Record<string, any>;
      assert.equal(confirmed.status, 200, JSON.stringify(confirmedBody));
      assert.equal(confirmedBody.status, 'paid');
      assert.equal(payout.paid.length, sent + 1, 'verification never sends a second payout');
      const paid = await store.order(developer.id, id);
      assert.equal(paid.status, 'paid');
      assert.equal(paid.receipt, 'transfer:9001');
      assert.equal(paid.payout?.status, 'paid');
      const again = await send(details);
      assert.equal(again.status, 409);
    } finally {
      payout.gate = null;
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };
    }
  });

  it('answers a second pay-transfer while one is in flight without sending a second payout', async () => {
    const id = await approvedOrder('race1');
    let release!: () => void;
    payout.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9100', status: 'paid', needsOtp: false };
    const sent = payout.paid.length;
    const send = () =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ bank_code: '090175', account_number: '0690000032', user_ref: 'buyer-1' }),
      });
    try {
      const first = send();
      while (payout.paid.length === sent) await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await send();
      assert.equal(second.status, 200, await second.clone().text());
      const secondBody = (await second.json()) as Record<string, any>;
      assert.equal(secondBody.status, 'pending', 'a fresh claim with no processor id answers pending, never a stuck conflict');
      assert.match(String(secondBody.next_step), /reconcile/);
      assert.equal(payout.paid.length, sent + 1, 'the second call never sends a second payout');
      release();
      const firstAnswer = await first;
      assert.equal(firstAnswer.status, 200, await firstAnswer.clone().text());
      const firstBody = (await firstAnswer.json()) as Record<string, any>;
      assert.equal(firstBody.status, 'paid');
      assert.equal(payout.paid.length, sent + 1, 'only one payout was sent');
    } finally {
      release();
      payout.gate = null;
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };
    }
  });

  it('claims the payout on the order before the rail is called, so a rail failure never sends it twice', async () => {
    const id = await approvedOrder('claim1');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032' };
    const sent = payout.paid.length;
    let claimedDuring: Record<string, any> = {};
    payout.during = async () => {
      const during = await store.order(developer.id, id);
      claimedDuring = during.payout as unknown as Record<string, any>;
    };
    payout.failWith = new Error('the rail connection dropped');
    try {
      const unanswered = await send(details);
      assert.equal(unanswered.status, 200, await unanswered.clone().text());
      const unansweredBody = (await unanswered.json()) as Record<string, any>;
      assert.equal(unansweredBody.status, 'pending', 'an unanswered rail call is unknown, not failed');
      assert.match(String(unansweredBody.next_step), /reconcile/);
      assert.equal(payout.paid.length, sent + 1);
      // The claim was already on the order while the rail was being called.
      assert.equal(claimedDuring.reference, `payout_${id}`);
      assert.equal(claimedDuring.status, 'pending');
      assert.equal(claimedDuring.id, null, 'no processor id yet while the rail call is in flight');
      const after = await store.order(developer.id, id);
      assert.equal(after.status, 'awaiting_user', 'nothing is marked paid or failed on an unanswered rail call');
      assert.equal(after.payout?.id, null);
      // While the claim is fresh the retry answers pending and does not call the
      // rail again: a payout that went out without an id is never assumed unsent.
      payout.during = null;
      payout.failWith = null;
      const again = await send(details);
      assert.equal(again.status, 200, await again.clone().text());
      const againBody = (await again.json()) as Record<string, any>;
      assert.equal(againBody.status, 'pending');
      assert.match(String(againBody.next_step), /reconcile/);
      assert.equal(payout.paid.length, sent + 1, 'the rail was asked once, not twice');
      // Past the claim window the rail is asked by the reference before anything
      // is decided: when it has no record, the money may still move, so the order
      // is never failed on a guess and stays open for the processor to be checked.
      const stale = await store.order(developer.id, id);
      const old = Date.now() - 5 * 60_000;
      await store.recordPayout(developer.id, id, { ...stale.payout!, createdAt: old, updatedAt: old }, old);
      const unansweredByReference = await send(details);
      assert.equal(unansweredByReference.status, 200, await unansweredByReference.clone().text());
      const staleBody = (await unansweredByReference.json()) as Record<string, any>;
      assert.equal(staleBody.status, 'pending');
      assert.match(String(staleBody.next_step), /check with the processor/i);
      assert.match(String(staleBody.next_step), /cancel the order/i);
      assert.equal(payout.paid.length, sent + 1, 'reconciling a claim never sends it again');
      assert.ok(payout.referenceCalls >= 1, 'the rail was asked by the reference it was sent with');
      const stillOpen = await store.order(developer.id, id);
      assert.equal(stillOpen.status, 'awaiting_user', 'an unverifiable claim never fails an order whose money may have moved');
      assert.equal(stillOpen.payout?.status, 'pending');
      assert.equal(stillOpen.receipt, null);
      // The rail then reports the transfer paid by its reference: the order is paid.
      payout.byReference = 'paid';
      const confirmed = await send(details);
      assert.equal(confirmed.status, 200, await confirmed.clone().text());
      const confirmedBody = (await confirmed.json()) as Record<string, any>;
      assert.equal(confirmedBody.status, 'paid');
      assert.equal(payout.paid.length, sent + 1, 'the transfer was found, not sent again');
      const paidOrder = await store.order(developer.id, id);
      assert.equal(paidOrder.status, 'paid');
      assert.equal(paidOrder.payout?.status, 'paid');
    } finally {
      payout.byReference = null;
      payout.during = null;
      payout.failWith = null;
    }
  });

  it('fails an id-less claim only when the rail itself says the transfer failed', async () => {
    const id = await approvedOrder('claim3');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032' };
    const sent = payout.paid.length;
    payout.failWith = new Error('the rail connection dropped');
    try {
      const unanswered = await send(details);
      assert.equal(unanswered.status, 200, await unanswered.clone().text());
      payout.failWith = null;
      const stale = await store.order(developer.id, id);
      const old = Date.now() - 5 * 60_000;
      await store.recordPayout(developer.id, id, { ...stale.payout!, createdAt: old, updatedAt: old }, old);
      payout.byReference = 'failed';
      const refused = await send(details);
      assert.equal(refused.status, 200, await refused.clone().text());
      const body = (await refused.json()) as Record<string, any>;
      assert.equal(body.status, 'failed');
      assert.match(String(body.next_step), /Nothing was paid/);
      assert.equal(payout.paid.length, sent + 1, 'a failed claim is never sent again');
      const ended = await store.order(developer.id, id);
      assert.equal(ended.status, 'failed');
      assert.equal(ended.payout?.status, 'failed');
      assert.equal(ended.receipt, null);
    } finally {
      payout.byReference = null;
      payout.failWith = null;
    }
  });

  it('records a refusal the rail stated as a failed payout and fails the order', async () => {
    const id = await approvedOrder('claim2');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032' };
    const sent = payout.paid.length;
    payout.failWith = new CommerceError('rail_unavailable', 'flutterwave refused the transfer: Invalid account number', {
      processor: 'flutterwave',
      status: 400,
    });
    try {
      const refused = await send(details);
      assert.equal(refused.status, 200, await refused.clone().text());
      const body = (await refused.json()) as Record<string, any>;
      assert.equal(body.status, 'failed');
      assert.match(String(body.reason), /refused the transfer/);
      assert.match(String(body.next_step), /Nothing was paid/);
      assert.equal(payout.paid.length, sent + 1);
      const ended = await store.order(developer.id, id);
      assert.equal(ended.status, 'failed');
      assert.equal(ended.payout?.status, 'failed');
      // A failed payout is never sent again.
      payout.failWith = null;
      const again = await send(details);
      assert.equal(again.status, 409, await again.clone().text());
      assert.equal(payout.paid.length, sent + 1);
    } finally {
      payout.failWith = null;
    }
  });

  it('refuses to verify a pending payout on a rail that did not issue it', async () => {
    const id = await approvedOrder('rail1');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032' };
    payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9200', status: 'pending', needsOtp: false };
    const callsBefore = payout.statusCalls;
    try {
      const held = await send(details);
      assert.equal(held.status, 200, await held.clone().text());
      // The deployment now pays through the other processor: the pending payout's
      // id belongs to the old rail and is not asked of the new one.
      payout.id = 'paystack';
      const wrongRail = await send(details);
      assert.equal(wrongRail.status, 409, await wrongRail.clone().text());
      const wrongRailBody = (await wrongRail.json()) as Record<string, any>;
      assert.equal(wrongRailBody.payout_rail, 'flutterwave');
      assert.equal(payout.statusCalls, callsBefore, 'the other rail was never asked about this id');
      const still = await store.order(developer.id, id);
      assert.equal(still.payout?.rail, 'flutterwave');
      assert.equal(still.status, 'awaiting_user');
    } finally {
      payout.id = 'flutterwave';
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };
    }
  });

  it('does not report a failed order as paid when the rail says the transfer went through', async () => {
    const id = await approvedOrder('terminal1');
    const developer = (await store.developerByKey(api.key))!;
    const send = (body: unknown) =>
      fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
        method: 'POST',
        headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: 'buyer-1', ...(body as Record<string, unknown>) }),
      });
    const details = { bank_code: '090175', account_number: '0690000032' };
    payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9300', status: 'pending', needsOtp: false };
    try {
      const held = await send(details);
      assert.equal(held.status, 200, await held.clone().text());
      // The order ends while the transfer is still settling.
      await store.recordEvent(developer.id, id, { type: 'failed', actor: 'system' });
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '9300', status: 'paid', needsOtp: false };
      const answered = await send(details);
      assert.equal(answered.status, 409, await answered.clone().text());
      const body = (await answered.json()) as Record<string, any>;
      assert.match(String(body.message), /not marked paid/);
      assert.equal(body.order_status, 'failed');
      const after = await store.order(developer.id, id);
      assert.equal(after.status, 'failed', 'a terminal order stays terminal');
      assert.equal(after.payout?.status, 'paid', 'the payout record says what the rail said');
      assert.equal(after.receipt, null);
    } finally {
      payout.result = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };
    }
  });
});
