import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney } from '../src/core/money.ts';
import { FlutterwaveRail, PaystackRail, parseLagosTime, processorRail } from '../src/payments/rails.ts';
import {
  FLUTTERWAVE_CHARGE,
  FLUTTERWAVE_NOT_FOUND,
  PAYSTACK_CHARGE,
  PAYSTACK_REFUSED,
  TEST_ENV,
  flutterwaveCharge,
  flutterwaveVerify,
  paystackCharge,
  paystackVerify,
  stubHttp,
} from './fixtures/processors.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const quote = naira('5000.00');

const request = {
  reference: 'ord_000000000000000000000001',
  amount: quote,
  customer: { email: 'agent@example.com', name: 'Bailey Agent', phone: '08000000000' },
};

describe('paystack rail, through the charge API', async () => {
  it('turns a charge into the transfer the person must make', async () => {
    const { http, calls } = stubHttp([PAYSTACK_CHARGE]);
    const rail = new PaystackRail({ env: TEST_ENV, http, now: () => Date.parse('2026-12-04T13:03:56.000Z') });
    const details = await rail.createTransfer(request);

    assert.equal(details.rail, 'paystack');
    assert.equal(details.bank, 'Test Bank');
    assert.equal(details.accountName, 'PAYSTACK CHECKOUT');
    assert.equal(details.accountNumber, '1231051389');
    assert.deepEqual(details.amount, { currency: 'NGN', units: 500_000 });
    assert.equal(details.reference, 'p4a-1796389436739');
    assert.equal(details.expiresAt, Date.parse('2026-12-04T13:33:56.000Z'));

    const sent = calls[0];
    assert.ok(sent);
    assert.equal(sent.url, 'https://api.paystack.co/charge');
    assert.equal(sent.headers.authorization, `Bearer ${TEST_ENV.PAYSTACK_SECRET_KEY}`);
    const body = sent.body as any;
    assert.equal(body.amount, 500_000);
    assert.equal(body.reference, 'ord_000000000000000000000001');
    // The sandbox rejected the expiry beside the amount; it belongs inside bank_transfer.
    assert.equal(body.bank_transfer.account_expires_at, '2026-12-04T13:33:56.000Z');
    assert.equal(body.account_expires_at, undefined);
  });

  it('refuses a live key before it asks the processor for anything', async () => {
    const { http, calls } = stubHttp([PAYSTACK_CHARGE]);
    const rail = new PaystackRail({ env: { ...TEST_ENV, PAYSTACK_SECRET_KEY: 'sk_live_abcdef' }, http });
    await assert.rejects(
      () => rail.createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );
    assert.equal(calls.length, 0);
  });

  it('refuses to run without a key', async () => {
    const { http } = stubHttp([PAYSTACK_CHARGE]);
    const rail = new PaystackRail({ env: {}, http });
    await assert.rejects(
      () => rail.createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );
  });

  it('refuses an instruction that states no amount, as a rail fault and not a re-quote', async () => {
    const noAmount = {
      status: 200,
      body: { ...PAYSTACK_CHARGE.body, data: { ...PAYSTACK_CHARGE.body.data, amount: undefined } },
    };
    await assert.rejects(
      () => new PaystackRail({ env: TEST_ENV, http: stubHttp([noAmount]).http }).createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );

    const unreadable = flutterwaveCharge('not money');
    await assert.rejects(
      () => new FlutterwaveRail({ env: TEST_ENV, http: stubHttp([unreadable]).http }).createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );
  });

  it('refuses an amount the processor did not adopt', async () => {
    const wrong = { status: 200, body: { ...PAYSTACK_CHARGE.body, data: { ...PAYSTACK_CHARGE.body.data, amount: 400_000 } } };
    const { http } = stubHttp([wrong]);
    const rail = new PaystackRail({ env: TEST_ENV, http });
    await assert.rejects(
      () => rail.createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'approval_changed',
    );
  });

  it('reports what the processor says happened, and never calls a mismatch paid', async () => {
    const pending = new PaystackRail({ env: TEST_ENV, http: stubHttp([paystackVerify('ongoing')]).http });
    assert.equal(await pending.watch(request.reference, quote), 'pending');

    const paid = new PaystackRail({ env: TEST_ENV, http: stubHttp([paystackVerify('success')]).http });
    assert.equal(await paid.watch(request.reference, quote), 'paid');

    const short = new PaystackRail({ env: TEST_ENV, http: stubHttp([paystackVerify('success', 400_000)]).http });
    assert.equal(await short.watch(request.reference, quote), 'failed');

    const abandoned = new PaystackRail({ env: TEST_ENV, http: stubHttp([paystackVerify('abandoned')]).http });
    assert.equal(await abandoned.watch(request.reference, quote), 'failed');

    const refused = new PaystackRail({ env: TEST_ENV, http: stubHttp([PAYSTACK_REFUSED]).http });
    assert.equal(await refused.watch(request.reference, quote), 'unknown');

    const odd = new PaystackRail({ env: TEST_ENV, http: stubHttp([paystackVerify('quarantined_by_bank')]).http });
    assert.equal(await odd.watch(request.reference, quote), 'unknown');
  });

  it('states the amount in kobo, the unit the processor adopts', async () => {
    const { http, calls } = stubHttp([paystackCharge(123_456)]);
    const rail = new PaystackRail({ env: TEST_ENV, http });
    const details = await rail.createTransfer({ ...request, amount: naira('1234.56') });
    assert.equal((calls[0]?.body as any).amount, 123_456);
    assert.deepEqual(details.amount, { currency: 'NGN', units: 123_456 });
  });
});

describe('flutterwave rail, through the charges API', async () => {
  it('turns a charge into the transfer the person must make', async () => {
    const { http, calls } = stubHttp([FLUTTERWAVE_CHARGE]);
    const rail = new FlutterwaveRail({ env: TEST_ENV, http });
    const details = await rail.createTransfer(request);

    assert.equal(details.rail, 'flutterwave');
    assert.equal(details.bank, 'Mock Bank');
    assert.equal(details.accountNumber, '0067100155');
    assert.deepEqual(details.amount, { currency: 'NGN', units: 500_000 });
    assert.equal(details.expiresAt, Date.UTC(2026, 11, 4, 13, 4, 12));

    const sent = calls[0];
    assert.ok(sent);
    assert.equal(sent.url, 'https://api.flutterwave.com/v3/charges?type=bank_transfer');
    const body = sent.body as any;
    assert.equal(body.tx_ref, request.reference);
    assert.equal(body.amount, '5000.00');
    assert.equal(body.payment_options, undefined);
  });

  it('refuses a live key', async () => {
    const { http, calls } = stubHttp([FLUTTERWAVE_CHARGE]);
    const rail = new FlutterwaveRail({ env: { ...TEST_ENV, FLUTTERWAVE_SECRET_KEY: 'FLWSECK-abcdef-123' }, http });
    await assert.rejects(
      () => rail.createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );
    assert.equal(calls.length, 0);
  });

  it('treats a refusal from the processor as a rail failure, not a payment', async () => {
    const { http } = stubHttp([{ status: 400, body: { status: 'error', message: 'Invalid request' } }]);
    const rail = new FlutterwaveRail({ env: TEST_ENV, http });
    await assert.rejects(
      () => rail.createTransfer(request),
      (error: Error & { code?: string }) => error.code === 'rail_unavailable',
    );
  });

  it('keeps asking until the processor settles it, and asks once by default', async () => {
    const once = stubHttp([paystackVerify('ongoing')]);
    assert.equal(await new PaystackRail({ env: TEST_ENV, http: once.http }).watch(request.reference, quote), 'pending');
    assert.equal(once.calls.length, 1);

    const settling = stubHttp([paystackVerify('ongoing'), paystackVerify('success')]);
    const settled = await new PaystackRail({ env: TEST_ENV, http: settling.http }).watch(request.reference, quote, {
      timeoutMs: 500,
      pollMs: 5,
    });
    assert.equal(settled, 'paid');
    assert.equal(settling.calls.length, 2);

    const stalled = stubHttp([paystackVerify('queued')]);
    assert.equal(
      await new PaystackRail({ env: TEST_ENV, http: stalled.http }).watch(request.reference, quote, { timeoutMs: 60, pollMs: 10 }),
      'pending',
    );
  });

  it('reads an unsettled reference as pending, not as an error', async () => {
    const rail = new FlutterwaveRail({ env: TEST_ENV, http: stubHttp([FLUTTERWAVE_NOT_FOUND]).http });
    assert.equal(await rail.watch(request.reference, quote), 'pending');
  });

  it('reads the settled states, and checks the amount', async () => {
    const paid = new FlutterwaveRail({ env: TEST_ENV, http: stubHttp([flutterwaveVerify('successful')]).http });
    assert.equal(await paid.watch(request.reference, quote), 'paid');

    const short = new FlutterwaveRail({ env: TEST_ENV, http: stubHttp([flutterwaveVerify('successful', 4000)]).http });
    assert.equal(await short.watch(request.reference, quote), 'failed');

    const failed = new FlutterwaveRail({ env: TEST_ENV, http: stubHttp([flutterwaveVerify('failed')]).http });
    assert.equal(await failed.watch(request.reference, quote), 'failed');
  });
});

describe('processor rails', async () => {
  it('are chosen by processor name, and only the processors', async () => {
    assert.equal(processorRail('paystack')?.id, 'paystack');
    assert.equal(processorRail('flutterwave')?.id, 'flutterwave');
    assert.equal(processorRail('bank_transfer'), null);
    assert.equal(processorRail('jumia'), null);
  });
});

describe('expiry text', async () => {
  it('reads Flutterwave’s Lagos wall-clock time as West Africa Time', async () => {
    assert.equal(parseLagosTime('2026-12-04 2:04:12 PM'), Date.UTC(2026, 11, 4, 13, 4, 12));
    assert.equal(parseLagosTime('2026-12-04 12:05:00 AM'), Date.UTC(2026, 11, 3, 23, 5, 0));
    assert.equal(parseLagosTime('2026-12-04 12:00:00 PM'), Date.UTC(2026, 11, 4, 11, 0, 0));
    assert.equal(parseLagosTime('2026-12-04T13:33:56.000Z'), Date.parse('2026-12-04T13:33:56.000Z'));
    assert.equal(parseLagosTime('soon'), null);
    assert.equal(parseLagosTime(undefined), null);
  });
});
