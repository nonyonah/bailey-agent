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
  readonly id = 'flutterwave' as const;
  readonly paid: PayoutRequest[] = [];
  result: PayoutResult = { rail: 'flutterwave', reference: 'payout_ord', id: '4242', status: 'paid', needsOtp: false };

  async pay(request: PayoutRequest): Promise<PayoutResult> {
    this.paid.push(request);
    return { ...this.result, reference: request.reference };
  }

  async status(_id: string): Promise<PayoutOutcome> {
    return this.result.status;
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

const pay = (body: unknown) =>
  fetch(`${api.base}/v1/orders/${orderId}/pay-transfer`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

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
});

describe('the ceiling on money our own rails move', () => {
  const salt = 'payout-salt-0123456789abcdef012345';
  const person = 'capped-buyer';
  let orders = 0;
  /** An order for this person, waiting on the approval it already has. */
  const orderFor = async (total: string): Promise<string> => {
    const developer = (await store.developerByKey(api.key))!;
    orders += 1;
    const created = await store.createOrder({
      developerId: developer.id,
      merchant: 'jumia',
      quoteId: `qte_${'b'.repeat(24)}`,
      termsHash: 'terms-capped',
      title: 'Indomie Instant Noodles Chicken 70 g x40',
      quantity: 1,
      total: naira(total),
      maxSpend: naira('50000.00'),
      userRefHash: store.userRefHash(person, salt),
      idempotencyKey: `capped-${orders}`,
    }, CAPS);
    await store.recordEvent(developer.id, created.id, { type: 'approval_opened', actor: 'system' });
    await store.recordEvent(developer.id, created.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'challenge-2', verifiedAt: Date.now(), termsHash: 'terms-capped' },
    });
    return created.id;
  };
  const payOrder = (id: string) =>
    fetch(`${api.base}/v1/orders/${id}/pay-transfer`, {
      method: 'POST',
      headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
      body: JSON.stringify({ bank_code: '090175', account_number: '0690000032', account_name: 'Supermart Ltd' }),
    });
  const setLimits = (perOrder: number, daily: number, weekly: number) =>
    store.saveSpendLimits({
      userRefHash: store.userRefHash(person, salt), currency: 'NGN', perOrder, daily, weekly,
    });

  it('refuses a transfer above the person’s own limit before the rail is called', async () => {
    await setLimits(1_000_000, 1_200_000, 1_200_000); // ₦10,000 a transfer
    const id = await orderFor('16699.00');
    const before = payout.paid.length;
    const answered = await payOrder(id);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402);
    assert.equal(body.error, 'spend_cap');
    assert.match(String(body.message), /per-transfer limit/);
    assert.equal(payout.paid.length, before, 'no payout was attempted');
  });

  it('pays once the person moves their own number, and counts what it sent', async () => {
    await setLimits(2_000_000, 3_000_000, 4_000_000); // ₦20,000 a transfer
    const id = await orderFor('16699.00');
    const answered = await payOrder(id);
    assert.equal(answered.status, 200);
    assert.equal(((await answered.json()) as Record<string, any>).status, 'paid');

    const spent = await store.spentSince(store.userRefHash(person, salt), 'NGN', Date.now() - 86_400_000);
    assert.equal(spent, 1_669_900, 'the payout is now in the daily window');
  });

  it('refuses the second transfer of the day once the day is used up', async () => {
    await setLimits(2_000_000, 2_000_000, 4_000_000); // ₦20,000 a day, one ₦16,699 already sent
    const id = await orderFor('16699.00');
    const answered = await payOrder(id);
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402);
    assert.equal(body.error, 'spend_cap');
    assert.match(String(body.message), /daily limit/);
  });
});
