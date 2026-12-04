import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney } from '../src/core/money.ts';
import { normalizeRecipient } from '../src/billers/recipients.ts';
import { parseCatalogue } from '../src/billers/catalogue.ts';
import { VtpassProvider, billerFromEnv } from '../src/billers/vtpass.ts';
import { DisabledBiller } from '../src/billers/types.ts';
import { BillerAdapter } from '../src/merchants/biller/adapter.ts';

const naira = (value: string) => parseMoney(value, 'NGN');

const AIRTIME = {
  id: 'mtn-airtime-500',
  kind: 'airtime' as const,
  network: 'mtn',
  title: 'MTN airtime ₦500',
  serviceId: 'mtn',
  account: 'phone' as const,
  amount: naira('500.00'),
};

const DSTV = {
  id: 'dstv-compact',
  kind: 'tv' as const,
  network: 'dstv',
  title: 'DStv Compact',
  serviceId: 'dstv',
  variationCode: 'dstv-compact',
  account: 'smartcard' as const,
  amount: naira('19000.00'),
};

const PHONE = { local: '08031234567', national: '8031234567', countryCode: 'NG' as const };
const SMARTCARD = { local: '1234567890', national: '1234567890', countryCode: 'NG' as const };

function fakeFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown }) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const result = handler(String(url), init);
    return new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), {
      status: result.status ?? 200,
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function provider(impl: typeof fetch) {
  return new VtpassProvider({
    apiKey: 'api_' + 'a'.repeat(12),
    secretKey: 'sec_' + 's'.repeat(12),
    publicKey: 'pub_' + 'p'.repeat(12),
    environment: 'sandbox',
    fetch: impl,
  });
}

describe('who a top-up goes to', () => {
  it('reads the same Nigerian number written three ways', () => {
    for (const written of ['0803 123 4567', '+2348031234567', '2348031234567', '08031234567']) {
      assert.deepEqual(normalizeRecipient('airtime', written), PHONE, written);
    }
  });

  it('refuses a number that would send airtime nowhere', () => {
    for (const bad of ['', '0803123456', '080312345678', '0812345678', 'not a number', '+1 415 555 0100']) {
      assert.throws(
        () => normalizeRecipient('airtime', bad),
        (error: Error & { code?: string; details?: { at?: string } }) =>
          error.code === 'invalid_input' && error.details?.at === 'recipient',
        bad,
      );
    }
  });

  it('reads a smartcard for TV and refuses a short one', () => {
    assert.deepEqual(normalizeRecipient('tv', '1234 567 890'), SMARTCARD);
    for (const bad of ['123456789', '1234567890123', 'smart card']) {
      assert.throws(() => normalizeRecipient('tv', bad), /10 to 12 digits/);
    }
  });
});

describe('what we sell', () => {
  it('parses a configured catalogue and reads the account off the kind', () => {
    const catalogue = parseCatalogue(
      JSON.stringify([
        { id: 'mtn-airtime-500', kind: 'airtime', network: 'MTN', title: 'MTN airtime ₦500', serviceId: 'mtn', amount: '500.00' },
        { id: 'dstv-compact', kind: 'tv', network: 'dstv', title: 'DStv Compact', serviceId: 'dstv', variationCode: 'dstv-compact', amount: '19000.00' },
      ]),
    );
    assert.equal(catalogue.length, 2);
    assert.equal(catalogue[0]?.network, 'mtn', 'the network is lower case for matching');
    assert.equal(catalogue[0]?.account, 'phone');
    assert.equal(catalogue[1]?.account, 'smartcard');
    assert.equal(catalogue[1]?.variationCode, 'dstv-compact');
  });

  it('stops the service on a catalogue it cannot price', () => {
    assert.throws(() => parseCatalogue('{'), /valid JSON/);
    assert.throws(() => parseCatalogue('{}'), /JSON array/);
    assert.throws(() => parseCatalogue('[{"id":"a","kind":"nope","network":"mtn","title":"t","serviceId":"mtn","amount":"1.00"}]'), /kind must be one of/);
    assert.throws(
      () => parseCatalogue('[{"id":"a","kind":"airtime","network":"mtn","title":"t","serviceId":"mtn","amount":"0.00"}]'),
      /COMMERCE_BILLER_SKUS\[0\]: amount: amount must be positive/,
      'a price we cannot state stops the boot, and names the row',
    );
    assert.throws(
      () =>
        parseCatalogue(
          '[{"id":"a","kind":"airtime","network":"mtn","title":"t","serviceId":"mtn","amount":"1.00"},{"id":"a","kind":"airtime","network":"mtn","title":"t","serviceId":"mtn","amount":"1.00"}]',
        ),
      /duplicates the id/,
    );
    assert.deepEqual(parseCatalogue(undefined), [], 'nothing configured is an empty catalogue, not an error');
  });
});

describe('paying through VTpass', () => {
  it('sends the SKU amount and the caller\'s request id, and never a total of its own', async () => {
    const { impl, calls } = fakeFetch(() => ({
      body: { code: '000', content: { transactions: { status: 'delivered', transactionId: '1741599286' } } },
    }));
    const payment = await provider(impl).pay({ sku: DSTV, recipient: SMARTCARD }, 'req_' + 'r'.repeat(20));

    assert.deepEqual(payment, { kind: 'paid', reference: '1741599286' });
    const call = calls[0];
    assert.ok(call);
    assert.match(call.url, /^https:\/\/sandbox\.vtpass\.com\/api\/pay$/);
    assert.equal(call.headers['api-key'], 'api_' + 'a'.repeat(12));
    assert.equal(call.headers['secret-key'], 'sec_' + 's'.repeat(12));
    const body = call.body as Record<string, unknown>;
    assert.equal(body.request_id, 'req_' + 'r'.repeat(20), 'the idempotency key is the request id');
    assert.equal(body.amount, '19000.00', 'the price is the one the SKU states');
    assert.equal(body.variation_code, 'dstv-compact');
    assert.equal(body.billersCode, '1234567890', 'a smartcard is sent as written');
  });

  it('sends the number without its leading zero for airtime, and no variation', async () => {
    const { impl, calls } = fakeFetch(() => ({
      body: { code: '000', content: { transactions: { status: 'delivered', transactionId: 't1' } } },
    }));
    await provider(impl).pay({ sku: AIRTIME, recipient: PHONE }, 'req_airtime_1');
    const body = calls[0]?.body as Record<string, unknown>;
    assert.equal(body.billersCode, '8031234567');
    assert.equal(body.phone, '8031234567');
    assert.equal('variation_code' in body, false, 'airtime has no variation to send');
    assert.equal(body.serviceID, 'mtn');
  });

  it('will not call a processed-but-pending top-up paid', async () => {
    for (const status of ['pending', 'initiated']) {
      const { impl } = fakeFetch(() => ({ body: { code: '000', content: { transactions: { status, transactionId: 't2' } } } }));
      const payment = await provider(impl).pay({ sku: AIRTIME, recipient: PHONE }, 'req_pending_1');
      assert.equal(payment.kind, 'pending', status);
    }
  });

  it('will not call a state it does not know paid, or failed', async () => {
    const { impl } = fakeFetch(() => ({ body: { code: '000', content: { transactions: { status: 'queued_elsewhere', transactionId: 't3' } } } }));
    const payment = await provider(impl).pay({ sku: AIRTIME, recipient: PHONE }, 'req_unknown_1');
    assert.equal(payment.kind, 'unknown');
    assert.equal(payment.reference, 't3', 'the reference is kept so it can be requeried');
  });

  it('reads a server error as an unknown outcome, and a rejection as no payment', async () => {
    const server = fakeFetch(() => ({ status: 500, body: { message: 'upstream' } }));
    await assert.rejects(
      () => provider(server.impl).pay({ sku: AIRTIME, recipient: PHONE }, 'req_500_1'),
      (error: Error & { code?: string }) => error.code === 'outcome_unknown',
    );

    const rejected = fakeFetch(() => ({ status: 422, body: { message: 'bad request' } }));
    await assert.rejects(
      () => provider(rejected.impl).pay({ sku: AIRTIME, recipient: PHONE }, 'req_422_1'),
      (error: Error & { code?: string }) => error.code === 'payment_failed',
    );
  });

  it('refuses to send without a request id, because a retry could then buy twice', async () => {
    const { impl, calls } = fakeFetch(() => ({ body: { code: '000' } }));
    await assert.rejects(() => provider(impl).pay({ sku: AIRTIME, recipient: PHONE }, ''), /request id is required/);
    assert.equal(calls.length, 0);
  });

  it('requeries with the public key and resolves the truth', async () => {
    const { impl, calls } = fakeFetch(() => ({
      body: { code: '000', content: { transactions: { status: 'delivered', transactionId: 't4' } } },
    }));
    const payment = await provider(impl).status('t4', 'req_requery_1');
    assert.deepEqual(payment, { kind: 'paid', reference: 't4' });
    const call = calls[0];
    assert.ok(call);
    assert.match(call.url, /\/api\/requery\?request_id=req_requery_1$/);
    assert.equal(call.headers['public-key'], 'pub_' + 'p'.repeat(12));
    assert.equal('secret-key' in call.headers, false, 'a read does not carry the secret');
  });
});

describe('the biller flag', () => {
  it('is off unless all three keys are configured', () => {
    assert.equal(billerFromEnv({}).id, 'none');
    assert.equal(billerFromEnv({ VTPASS_API_KEY: 'a'.repeat(10), VTPASS_SECRET_KEY: 's'.repeat(10) }).id, 'none');
    assert.equal(
      billerFromEnv({ VTPASS_API_KEY: 'a'.repeat(10), VTPASS_SECRET_KEY: 's'.repeat(10), VTPASS_PUBLIC_KEY: 'p'.repeat(10) }).id,
      'vtpass',
    );
  });

  it('refuses to pay anything while it is off', async () => {
    await assert.rejects(() => new DisabledBiller().pay(), /the biller is off/);
    assert.equal(await new DisabledBiller().status(), null);
  });
});

describe('a biller wearing the shopping interface', () => {
  const naira = (value: string) => parseMoney(value, 'NGN');
  const provider = (kind: 'paid' | 'pending' | 'failed' | 'unknown') => ({
    id: 'vtpass',
    enabled: true,
    calls: [] as Array<{ sku: unknown; idempotencyKey: string }>,
    async pay(input: { sku: unknown }, idempotencyKey: string) {
      this.calls.push({ sku: input.sku, idempotencyKey });
      return { kind, reference: 'vt_1' };
    },
    async status() {
      return { kind, reference: 'vt_1' };
    },
  });
  const context = { userId: 'dev_x', city: 'Lagos', device: 'desktop' as const };
  const address = { name: 'A', phone: '08031234567', street: '1 St', city: 'Lagos', state: 'Lagos' };

  it('finds a SKU by the words a person would use, and quotes the price it states', async () => {
    const adapter = new BillerAdapter([AIRTIME, DSTV], provider('paid'));
    const found = await adapter.search({ query: 'mtn', limit: 10 }, context);
    assert.deepEqual(found.items.map((item) => item.id), ['biller:mtn-airtime-500']);

    const terms = await adapter.quote(
      { itemId: 'biller:mtn-airtime-500', quantity: 1, delivery: { type: 'address', address }, mode: 'handoff', recipient: '0803 123 4567' },
      context,
    );
    assert.equal(terms.total.units, 50000);
    assert.equal(terms.totalIsFinal, true, 'the catalogue states the price, so no total can move');
    assert.equal(terms.recipient, '08031234567');
    assert.equal(terms.fees.delivery.units, 0);
  });

  it('refuses two top-ups as one order, and a quote with nobody to send to', async () => {
    const adapter = new BillerAdapter([AIRTIME], provider('paid'));
    await assert.rejects(
      () => adapter.quote({ itemId: 'biller:mtn-airtime-500', quantity: 2, delivery: { type: 'address', address }, mode: 'handoff', recipient: '08031234567' }, context),
      /one top-up/,
    );
    await assert.rejects(
      () => adapter.quote({ itemId: 'biller:mtn-airtime-500', quantity: 1, delivery: { type: 'address', address }, mode: 'handoff' }, context),
      (error: Error & { details?: { at?: string } }) => error.details?.at === 'recipient',
    );
  });

  it('sends one top-up per order, with a request id derived from the quote', async () => {
    const fake = provider('paid');
    const adapter = new BillerAdapter([AIRTIME], fake);
    const terms = await adapter.quote(
      { itemId: 'biller:mtn-airtime-500', quantity: 1, delivery: { type: 'address', address }, mode: 'handoff', recipient: '08031234567' },
      context,
    );
    const ref = await adapter.startOrder({ terms, approvalUrl: 'https://x', maxSpend: naira('500.00'), userRefHash: 'h' }, context);
    assert.equal(fake.calls.length, 1);
    assert.match(fake.calls[0]?.idempotencyKey ?? '', /^topup_/);
    assert.match(ref.merchantOrderId, /^vt_1:topup_/, 'the request id travels with the reference so it can be requeried');
  });

  it('will not call an unresolved top-up placed', async () => {
    for (const kind of ['pending', 'unknown'] as const) {
      const adapter = new BillerAdapter([AIRTIME], provider(kind));
      assert.equal(await adapter.getStatus({ merchantOrderId: 'vt_1:topup_x' }), null, kind);
    }
    const placed = new BillerAdapter([AIRTIME], provider('paid'));
    assert.equal((await placed.getStatus({ merchantOrderId: 'vt_1:topup_x' }))?.status, 'placed');
    const failed = new BillerAdapter([AIRTIME], provider('failed'));
    assert.equal((await failed.getStatus({ merchantOrderId: 'vt_1:topup_x' }))?.status, 'failed');
  });
});
