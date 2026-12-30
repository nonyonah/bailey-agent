import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store, type StoredOrder } from '../src/core/store.ts';
import { AdapterRegistry, type MerchantAdapter, type MerchantContext } from '../src/core/merchant.ts';
import { parseMoney, type Money } from '../src/core/money.ts';
import type { MerchantStatus, QuoteRequest, SearchInput } from '../src/core/merchant.ts';
import { Worker } from '../src/jobs/worker.ts';
import { reconcileOrder } from '../src/jobs/reconcile.ts';
import type { PaymentOutcome, PayoutOutcome, PayoutRail, PayoutRequest, PayoutResult, ProcessorRail } from '../src/payments/rails.ts';
import { createApiServer } from '../src/api/server.ts';
import type { WebhookAttempt } from '../src/api/webhooks.ts';

const approvalSecret = 'w'.repeat(40);
const userSalt = 'w'.repeat(32);
const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

const naira = (value: string) => parseMoney(value, 'NGN');

/** A merchant whose answer the test sets, so the worker's decisions are visible. */
class FixtureMerchant implements MerchantAdapter {
  readonly id = 'fixture';
  readonly modes = ['handoff'] as const;
  readonly rails = ['paystack'] as const;
  readonly allowlist = ['shop.example'];
  status: MerchantStatus | null = { status: 'paid' };
  calls = 0;

  async search(_input: SearchInput): Promise<{ items: never[]; cached: false }> {
    return { items: [], cached: false };
  }

  async item(): Promise<never> {
    throw new Error('not used');
  }

  async quote(request: QuoteRequest): Promise<any> {
    const unitPrice = naira('5000.00');
    const total = parseMoney(String(Number(unitPrice.units) / 100 * request.quantity), 'NGN');
    return {
      merchant: this.id,
      itemId: request.itemId,
      title: 'Generic Notebook A5',
      quantity: request.quantity,
      unitPrice,
      subtotal: total,
      fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
      total,
      totalIsFinal: true,
      paymentMethod: 'paystack',
      mode: request.mode,
      delivery: { summary: 'Lagos', targetHash: 'h'.repeat(43) },
      createdAt: Date.now(),
      expiresAt: Date.now() + 90_000,
    };
  }

  async startOrder(request: any): Promise<{ merchantOrderId: string; url: string }> {
    return { merchantOrderId: 'mrc_' + 'a'.repeat(24), url: `${request.approvalUrl}` };
  }

  async getStatus(): Promise<MerchantStatus | null> {
    this.calls += 1;
    return this.status;
  }
}

class StubRail implements ProcessorRail {
  readonly id = 'paystack' as const;
  outcome: PaymentOutcome = 'pending';
  watches = 0;
  creates = 0;

  async createTransfer(request: { reference: string; amount: Money }): Promise<any> {
    this.creates += 1;
    return {
      rail: 'paystack',
      bank: 'Test Bank',
      accountName: 'PAYSTACK CHECKOUT',
      accountNumber: '1231051389',
      amount: request.amount,
      reference: request.reference,
      expiresAt: Date.now() + 30 * 60_000,
    };
  }

  async watch(): Promise<PaymentOutcome> {
    this.watches += 1;
    return this.outcome;
  }
}

let store: Store;
let userRefHash: string;
let directory: string;
let registry: AdapterRegistry;
let merchant: FixtureMerchant;

async function order(merchantId = 'fixture', overrides: Record<string, unknown> = {}): Promise<StoredOrder> {
  const terms = {
    merchant: merchantId,
    itemId: 'item-1',
    title: 'Generic Notebook A5',
    quantity: 1,
    unitPrice: naira('5000.00'),
    subtotal: naira('5000.00'),
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total: naira('5000.00'),
    totalIsFinal: true,
    paymentMethod: 'paystack',
    mode: 'handoff' as const,
    delivery: { summary: 'Lagos', targetHash: 'h'.repeat(43) },
    createdAt: Date.now(),
    expiresAt: Date.now() + 90_000,
  };
  const created = await store.createOrder(
    {
      developerId: developerId,
      merchant: merchantId,
      quoteId: 'qte_' + 'b'.repeat(24),
      termsHash: 'c'.repeat(43),
      title: terms.title,
      quantity: 1,
      total: terms.total,
      maxSpend: naira('5000.00'),
      userRefHash,
      idempotencyKey: `key-${Math.random().toString(36).slice(2)}`,
      city: 'Lagos',
      device: 'desktop',
      ...overrides,
    },
    caps,
  );
  await store.recordEvent(developerId, created.id, { type: 'approval_opened', actor: 'system' });
  await store.recordEvent(developerId, created.id, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'apt_' + 'e'.repeat(24), verifiedAt: Date.now(), termsHash: 'c'.repeat(43) },
  });
  return await store.order(developerId, created.id);
}

let developerId: string;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-worker-'));
  store = new Store(path.join(directory, 'commerce.db'));
  userRefHash = store.userRefHash('worker-user', userSalt);
  developerId = (await store.registerDeveloper({ name: 'Worker', testMode: true, webhookUrl: 'https://shop.example/hook' })).id;
  merchant = new FixtureMerchant();
  registry = new AdapterRegistry();
  registry.register(merchant);
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('payment instructions in the store', async () => {
  it('keeps one instruction per order, and hands the same one back', async () => {
    const placed = await order();
    const payment = {
      rail: 'bank_transfer' as const,
      reference: placed.id,
      bank: 'Test Bank',
      accountName: 'PAYSTACK CHECKOUT',
      accountNumber: '1231051389',
      amount: placed.total,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    };
    const stored = await store.recordPayment(developerId, placed.id, payment);
    assert.deepEqual(stored.payment, payment);
    assert.deepEqual((await store.recordPayment(developerId, placed.id, payment)).payment, payment);
    await assert.rejects(() => store.recordPayment(developerId, placed.id, { ...payment, reference: 'other' }),
      (error: Error & { code?: string }) => error.code === 'conflict',
    );
  });

  it('lists only approved orders that a worker may look at, oldest first', async () => {
    const quoted = await store.createOrder(
      {
        developerId,
        merchant: 'fixture',
        quoteId: 'qte_' + 'f'.repeat(24),
        termsHash: 'c'.repeat(43),
        title: 'Unapproved',
        quantity: 1,
        total: naira('100.00'),
        maxSpend: naira('100.00'),
        userRefHash,
        idempotencyKey: 'unapproved-1',
      },
      caps,
    );
    const approved = await order();
    const listed = ((await store.ordersToReconcile(50))).map((entry: StoredOrder) => entry.id);
    assert.equal(listed.includes(approved.id), true);
    assert.equal(listed.includes(quoted.id), false);
  });
});

describe('reconciling against the merchant', async () => {
  const context = (): MerchantContext => ({ userId: userRefHash, city: 'Lagos', device: 'desktop' });

  it('advances a paid order to placed, and records what was spent', async () => {
    merchant.status = { status: 'paid', receipt: 'MRC-1' };
    const placed = await order();
    const result = await reconcileOrder(
      { store, registry, userSalt, onUpdate: () => undefined },
      developerId,
      placed.id,
      context(),
      'rest',
    );
    assert.equal(result.kind, 'advanced');
    assert.equal((await store.order(developerId, placed.id)).status, 'placed');
    assert.equal((await store.order(developerId, placed.id)).receipt, 'MRC-1');
  });

  it('says so, without moving anything, when the merchant shows nothing', async () => {
    merchant.status = null;
    const placed = await order();
    const result = await reconcileOrder({ store, registry, userSalt }, developerId, placed.id, context(), 'rest');
    assert.equal(result.kind, 'nothing');
    assert.equal((await store.order(developerId, placed.id)).status, 'awaiting_user');
  });

  it('refuses a total that differs from the approved one', async () => {
    merchant.status = { status: 'paid', observedTotal: naira('7200.00') };
    const placed = await order();
    const result = await reconcileOrder({ store, registry, userSalt }, developerId, placed.id, context(), 'rest');
    assert.equal(result.kind, 'mismatch');
    assert.equal((await store.order(developerId, placed.id)).status, 'awaiting_user');
  });
});

describe('the worker', async () => {
  it('settles a processor transfer with the rail and never on a pending reading', async () => {
    const rail = new StubRail();
    const worker = new Worker({ store, registry, userSalt, rail: () => rail });
    const placed = await order();
    await store.recordPayment(developerId, placed.id, {
      rail: 'paystack',
      reference: placed.id,
      bank: 'Test Bank',
      accountName: 'PAYSTACK CHECKOUT',
      accountNumber: '1231051389',
      amount: placed.total,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });

    rail.outcome = 'pending';
    const idle = await worker.tick();
    assert.equal(idle.settled, 0);
    assert.equal((await store.order(developerId, placed.id)).status, 'awaiting_user');

    rail.outcome = 'paid';
    const report = await worker.tick();
    assert.ok(report.settled >= 1);
    assert.equal((await store.order(developerId, placed.id)).status, 'paid');
    assert.equal(rail.watches, 2);
  });

  it('verifies a pending payout with the payout rail before marking the order paid', async () => {
    const placed = await order();
    const looked: string[] = [];
    let outcome: PayoutOutcome = 'pending';
    const payouts: PayoutRail = {
      id: 'flutterwave',
      async pay(_request: PayoutRequest): Promise<PayoutResult> {
        throw new Error('the worker verifies a payout, it never sends one');
      },
      async status(id: string): Promise<PayoutOutcome> {
        looked.push(id);
        return outcome;
      },
    };
    await store.recordPayout(developerId, placed.id, {
      rail: 'flutterwave',
      reference: `payout_${placed.id}`,
      id: '9001',
      bank: '090175',
      accountNumber: '0690000032',
      accountName: 'Supermart Ltd',
      amount: placed.total,
      status: 'pending',
      needsOtp: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const worker = new Worker({ store, registry, userSalt, rail: () => new StubRail(), payout: payouts });
    const idle = await worker.tick();
    assert.equal(idle.settled, 0);
    assert.equal((await store.order(developerId, placed.id)).status, 'awaiting_user');
    assert.deepEqual(looked, ['9001']);

    outcome = 'paid';
    const report = await worker.tick();
    assert.ok(report.settled >= 1);
    const paid = await store.order(developerId, placed.id);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, 'transfer:9001');
    assert.equal(paid.payout?.status, 'paid');
  });

  it('verifies a payout that has no processor id by the reference it was sent with', async () => {
    const placed = await order();
    const looked: string[] = [];
    let outcome: PayoutOutcome = 'unknown';
    const payouts: PayoutRail = {
      id: 'flutterwave',
      async pay(_request: PayoutRequest): Promise<PayoutResult> {
        throw new Error('the worker verifies a payout, it never sends one');
      },
      async status(_id: string): Promise<PayoutOutcome> {
        throw new Error('a claim with no id is looked up by its reference, never by id');
      },
      async statusByReference(reference: string): Promise<PayoutOutcome> {
        looked.push(reference);
        return outcome;
      },
    };
    await store.recordPayout(developerId, placed.id, {
      rail: 'flutterwave',
      reference: `payout_${placed.id}`,
      id: null,
      bank: '090175',
      accountNumber: '0690000032',
      accountName: 'Supermart Ltd',
      amount: placed.total,
      status: 'pending',
      needsOtp: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const worker = new Worker({ store, registry, userSalt, rail: () => new StubRail(), payout: payouts });
    const idle = await worker.tick();
    assert.equal(idle.settled, 0);
    assert.equal((await store.order(developerId, placed.id)).status, 'awaiting_user', 'unknown keeps the order open');
    assert.deepEqual(looked, [`payout_${placed.id}`]);

    outcome = 'paid';
    const report = await worker.tick();
    assert.ok(report.settled >= 1);
    const paid = await store.order(developerId, placed.id);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, `transfer:payout_${placed.id}`);
    assert.equal(paid.payout?.status, 'paid');
  });

  it('fails an order the rail refuses, and tells the developer', async () => {
    const rail = new StubRail();
    rail.outcome = 'failed';
    const worker = new Worker({ store, registry, userSalt, rail: () => rail });
    const placed = await order();
    await store.recordPayment(developerId, placed.id, {
      rail: 'paystack',
      reference: placed.id,
      bank: null,
      accountName: null,
      accountNumber: '1231051389',
      amount: placed.total,
      expiresAt: null,
      createdAt: Date.now(),
    });
    await worker.tick();
    assert.equal((await store.order(developerId, placed.id)).status, 'failed');
    assert.ok(((await store.pendingDeliveries(Date.now() + 1, 50))).length > 0);
  });

  it('keeps going when one store throws, and counts the failure', async () => {
    const rail = new StubRail();
    const worker = new Worker({ store, registry, userSalt, rail: () => rail });
    const broken = await order();
    const fine = await order();
    let seen = 0;
    (merchant as unknown as { status: MerchantStatus | null }).status = { status: 'paid' };
    const original = merchant.getStatus.bind(merchant);
    merchant.getStatus = async () => {
      seen += 1;
      if (seen === 1) throw new Error('store_unavailable');
      return original();
    };
    const report = await worker.tick();
    merchant.getStatus = original;
    assert.ok(report.failed >= 1);
    assert.ok(['placed', 'paid', 'awaiting_user'].includes((await store.order(developerId, broken.id)).status));
    assert.equal((await store.order(developerId, fine.id)).status !== 'awaiting_user', true);
  });

  it('drains the webhook deliveries it is given', async () => {
    const delivered: string[] = [];
    const webhooks = {
      async deliverDue(limit: number): Promise<WebhookAttempt[]> {
        const due = await store.pendingDeliveries(Date.now() + 1, limit);
        delivered.push(...due.map((entry) => entry.id));
        return due.map((entry) => ({ deliveryId: entry.id, url: entry.url, attempts: entry.attempts, status: 200, outcome: 'delivered' as const }));
      },
    };
    const worker = new Worker({ store, registry, userSalt, webhooks: webhooks as never });
    const report = await worker.tick();
    assert.equal(report.delivered, delivered.length);
  });

  it('ends an unpaid order that waited too long and releases its hold', async () => {
    const rail = new StubRail();
    const worker = new Worker({ store, registry, userSalt, rail: () => rail });
    const past = Date.now() - 3 * 60 * 60_000;
    const created = await store.createOrder(
      {
        developerId,
        merchant: 'fixture',
        quoteId: 'qte_' + 'd'.repeat(24),
        termsHash: 'c'.repeat(43),
        title: 'Stale order',
        quantity: 1,
        total: naira('5000.00'),
        maxSpend: naira('5000.00'),
        userRefHash,
        idempotencyKey: `stale-${Math.random().toString(36).slice(2)}`,
        city: 'Lagos',
        device: 'desktop',
      },
      caps,
      past,
    );
    await store.recordEvent(developerId, created.id, { type: 'approval_opened', actor: 'system' }, { now: past });
    const heldBefore = (await store.spend(developerId, 'NGN'))[0]?.units ?? 0;
    const report = await worker.tick();
    assert.ok(report.expired >= 1);
    const expired = await store.order(developerId, created.id);
    assert.equal(expired.status, 'failed');
    assert.match(String(expired.failureReason), /waited too long for payment/, 'the closed order says why');
    const heldAfter = (await store.spend(developerId, 'NGN'))[0]?.units ?? 0;
    assert.equal(heldAfter, heldBefore - 500_000, 'the hold is released');
  });

  it('keeps a card order waiting on the person’s passkey approval for the day its link lives', async () => {
    const rail = new StubRail();
    let at = Date.now();
    const worker = new Worker({ store, registry, userSalt, rail: () => rail, now: () => at });
    const created3hAgo = at - 3 * 60 * 60_000;
    const quoteId = `qte_${'e'.repeat(24)}`;
    // The approval link holds the quote for a day: the order it belongs to lives as long.
    await store.rememberQuote(developerId, quoteId, {
      merchant: 'cinema',
      itemId: 'cinema:viva:enugu',
      title: 'Viva Enugu. The Angry Birds Movie 3.',
      quantity: 1,
      unitPrice: naira('5000.00'),
      subtotal: naira('5000.00'),
      fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
      total: naira('5000.00'),
      totalIsFinal: false,
      paymentMethod: 'card',
      mode: 'handoff',
      delivery: { summary: 'Ada Okonkwo', targetHash: 'h'.repeat(43) },
      createdAt: created3hAgo,
      expiresAt: at + 21 * 60 * 60_000,
    }, created3hAgo);
    const created = await store.createOrder(
      {
        developerId,
        merchant: 'cinema',
        quoteId,
        termsHash: 'c'.repeat(43),
        title: 'Viva Enugu. The Angry Birds Movie 3.',
        quantity: 1,
        total: naira('5000.00'),
        maxSpend: naira('5000.00'),
        userRefHash,
        idempotencyKey: `approval-pending-${Math.random().toString(36).slice(2)}`,
        city: 'Lagos',
        device: 'desktop',
      },
      caps,
      created3hAgo,
    );
    await store.recordEvent(developerId, created.id, { type: 'approval_opened', actor: 'system' }, { now: created3hAgo });
    // Three hours on, past the two-hour unpaid TTL, the link is still good: the
    // order is kept rather than failed under the person's approval page.
    await worker.tick();
    assert.equal((await store.order(developerId, created.id)).status, 'awaiting_user', 'an order waiting on approval is not expired at two hours');

    // A day on, the link has run out and the order is closed with its reason.
    at = created3hAgo + 25 * 60 * 60_000;
    await worker.tick();
    const closed = await store.order(developerId, created.id);
    assert.equal(closed.status, 'failed');
    assert.match(String(closed.failureReason), /waited too long for payment/);
  });
});

describe('the transfer route', async () => {
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let key: string;
  let rail: StubRail;

  before(async () => {
    rail = new StubRail();
    const developer = await store.registerDeveloper({ name: 'Transfers', testMode: true });
    key = developer.apiKey;
    api = createApiServer({
      store,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      rail: () => rail,
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };

  async function placedOrder(): Promise<StoredOrder> {
    const developer = await store.developerByKey(key);
    assert.ok(developer);
    const quote = await post('/v1/quote', {
      item_id: `fixture:item-1`,
      quantity: 1,
      delivery: { type: 'coordinates', latitude: 6.5244, longitude: 3.3792 },
      user_ref: 'user-transfers',
    });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    const created = await post('/v1/orders', {
      quote_id: quote.body.quote_id,
      max_spend: { amount: '5000.00', currency: 'NGN' },
      idempotency_key: `tk-${Math.random().toString(36).slice(2)}`,
      user_ref: 'user-transfers',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.approval_url, undefined, 'no approval page of ours is opened for a transfer order');
    return await store.order(developer.id, created.body.order_id);
  }

  it('states an instruction for an order and keeps it', async () => {
    const order = await placedOrder();
    const first = await post(`/v1/orders/${order.id}/transfer`, { rail: 'paystack', customer: { email: 'buyer@example.com' } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.transfer.bank, 'Test Bank');
    assert.equal(first.body.transfer.account_number, '1231051389');
    assert.deepEqual(first.body.transfer.amount, { amount: '5000.00', currency: 'NGN' });
    assert.equal(rail.creates, 1);

    const again = await post(`/v1/orders/${order.id}/transfer`, { rail: 'paystack', customer: { email: 'buyer@example.com' } });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.transfer, first.body.transfer);
    assert.equal(rail.creates, 1);
  });

  it('refuses a rail the merchant cannot be paid through, and asks for what is missing', async () => {
    const order = await placedOrder();
    const noEmail = await post(`/v1/orders/${order.id}/transfer`, { rail: 'paystack' });
    assert.equal(noEmail.status, 400);
    assert.equal(noEmail.body.error, 'invalid_input');

    const unknownRail = await post(`/v1/orders/${order.id}/transfer`, { rail: 'flutterwave', customer: { email: 'buyer@example.com' } });
    assert.equal(unknownRail.status, 422);
    assert.equal(unknownRail.body.error, 'merchant_unsupported');

    const pageRail = await post(`/v1/orders/${order.id}/transfer`, { rail: 'bank_transfer', customer: { email: 'buyer@example.com' } });
    assert.equal(pageRail.status, 422);
  });

});
