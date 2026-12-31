/**
 * Watching a store's own page for a person-paid order.
 *
 * Two questions are answered here: when a page is worth reading again, and what
 * reading it does to the order. The page reader itself is faked, because these are
 * questions about the schedule and the order machine, not about Playwright.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, type StoredOrder } from '../src/core/store.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { Worker } from '../src/jobs/worker.ts';
import { observeBrowserOrder, observationIntervalMs } from '../src/jobs/observe.ts';
import { observeOrderPage, readStatusText, siteOf } from '../src/merchants/browser/order-status.ts';
import type { BrowserProvider, RunContext } from '../src/browser/session.ts';

const userSalt = 'o'.repeat(32);
const minute = 60_000;

const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  daily: parseMoney('200000.00', 'NGN'),
  weekly: parseMoney('1000000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

/**
 * A browser that shows whatever page a test hands it, in the shape the provider's
 * run gives a caller: one page, its text, and the audit line kept.
 */
class PageProvider implements BrowserProvider {
  text = 'Thank you for your order';
  /** What the page's iframes say, one entry per frame (a store's checkout lives in one). */
  frames: string[] = [];
  frameUrls: string[] = [];
  url = 'https://shop.example/orders/1008';
  opens: string[] = [];
  audits: unknown[] = [];
  allowlists: Array<readonly string[]> = [];

  async run<T>(context: RunContext, work: (run: any) => Promise<T>): Promise<T> {
    const self = this;
    self.allowlists.push(context.allowlist);
    const page = {
      locator: () => ({ innerText: async () => self.text }),
      frames: () => self.frames.map((text, index) => ({
        locator: () => ({ innerText: async () => text }),
        url: () => self.frameUrls[index] ?? '',
      })),
      url: () => self.url,
    };
    const run = {
      open: async (url: string) => {
        self.opens.push(url);
      },
      page,
      audit: async (name: string, detail: unknown) => {
        self.audits.push({ name, detail });
      },
    };
    return work(run);
  }
}

let store: Store;
let directory: string;
let developerId: string;
let userRefHash: string;

async function browserOrder(input: { statusUrl?: string | null; placedAt?: number } = {}): Promise<StoredOrder> {
  const created = await store.createOrder(
    {
      developerId,
      merchant: 'supermart',
      quoteId: 'qte_' + Math.random().toString(36).slice(2),
      termsHash: 'c'.repeat(43),
      title: '1kg Garri',
      quantity: 1,
      total: parseMoney('5000.00', 'NGN'),
      maxSpend: parseMoney('5000.00', 'NGN'),
      userRefHash,
      idempotencyKey: `key-${Math.random().toString(36).slice(2)}`,
      city: 'Lagos',
      device: 'desktop',
    },
    caps,
  );
  await store.recordEvent(developerId, created.id, { type: 'approval_opened', actor: 'system' });
  await store.recordEvent(developerId, created.id, { type: 'approval_verified', actor: 'human' }, {
    approval: { challengeId: 'apt_' + Math.random().toString(36).slice(2), verifiedAt: Date.now(), termsHash: 'c'.repeat(43) },
  });
  await store.setMerchantPlaced(created.id, {
    ref: '1008',
    statusUrl: input.statusUrl === undefined ? 'https://shop.example/orders/1008' : input.statusUrl,
  });
  return await store.order(developerId, created.id);
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-observe-'));
  store = new Store(path.join(directory, 'commerce.db'));
  userRefHash = store.userRefHash('observe-user', userSalt);
  developerId = (await store.registerDeveloper({ name: 'Observe', testMode: true })).id;
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('how often a page is worth reading', () => {
  it('looks sooner while the person may still be paying', () => {
    assert.equal(observationIntervalMs('awaiting_user'), 30 * minute);
    assert.equal(observationIntervalMs('awaiting_user', 'https://checkout.nomba.com/checkout/abc'), 15_000);
    assert.equal(observationIntervalMs('awaiting_user', 'https://genesiscinemas.com/internet-ticketing/book', true), 15_000, 'a page handed to the person is read every 15 seconds');
    assert.equal(observationIntervalMs('awaiting_user', null, true), 15_000);
    assert.equal(observationIntervalMs('awaiting_user', null, true, 10 * minute), minute, 'a handed page is read less often as it ages');
    assert.equal(observationIntervalMs('awaiting_user', null, true, 24 * 60 * minute), null, 'a handed page is not watched after a day');
    assert.equal(observationIntervalMs('paid'), 60 * minute);
    assert.equal(observationIntervalMs('placed'), 60 * minute);
  });

  it('never looks at an order the store finished with', () => {
    assert.equal(observationIntervalMs('shipped'), null);
    assert.equal(observationIntervalMs('delivered'), null);
    assert.equal(observationIntervalMs('failed'), null);
    assert.equal(observationIntervalMs('cancelled'), null);
  });
});

describe('which orders are due a look', () => {
  it('offers a fresh order at once, then not again until its interval passes', async () => {
    const fresh = await browserOrder();
    const at = Date.now();
    const due = await store.ordersToObserve({ now: at });
    assert.ok(due.some((entry) => entry.orderId === fresh.id));

    await store.markOrderObserved(fresh.id, at);
    const again = await store.ordersToObserve({ now: at + minute });
    assert.equal(again.some((entry) => entry.orderId === fresh.id), false, 'inside the half hour, no look');

    const later = await store.ordersToObserve({ now: at + 31 * minute });
    assert.ok(later.some((entry) => entry.orderId === fresh.id), 'past the half hour, look again');
  });

  it('looks every fifteen seconds at an order handed a page to pay on', async () => {
    const handed = await browserOrder();
    await store.setCardPayment(developerId, handed.id, { status: 'pending', handed_off: true, payment_url: 'https://genesiscinemas.com/internet-ticketing/pay' });
    const at = Date.now();
    await store.markOrderObserved(handed.id, at);
    const soon = await store.ordersToObserve({ now: at + 16_000 });
    assert.ok(soon.some((entry) => entry.orderId === handed.id), 'a handed-off order is read again within seconds, not half an hour');
  });

  it('passes over an order with no page to read', async () => {
    const noPage = await browserOrder({ statusUrl: null });
    const due = await store.ordersToObserve({ now: Date.now() });
    assert.equal(due.some((entry) => entry.orderId === noPage.id), false);
  });

  it('passes over an order the store finished, and one two weeks old', async () => {
    const done = await browserOrder();
    await store.recordEvent(developerId, done.id, { type: 'payment_confirmed', actor: 'merchant' });
    await store.recordEvent(developerId, done.id, { type: 'merchant_confirmed', actor: 'merchant' });
    await store.recordEvent(developerId, done.id, { type: 'shipment_confirmed', actor: 'merchant' });

    const old = await browserOrder();
    const inTwoWeeks = Date.now() + 15 * 86_400_000;

    const due = await store.ordersToObserve({ now: inTwoWeeks });
    assert.equal(due.some((entry) => entry.orderId === done.id), false, 'shipped: nothing to watch');
    assert.equal(due.some((entry) => entry.orderId === old.id), false, 'two weeks in, stop looking');
  });
});

describe('reading the store page for an order', () => {
  it('records the money as paid when the store says it arrived', async () => {
    const provider = new PageProvider();
    provider.text = 'Order #1008 - Paid. Payment received in full.';
    const order = await browserOrder();

    const result = await observeBrowserOrder({
      store,
      provider,
      developerId,
      order,
      now: Date.now(),
    });

    // The store's own number was already on the order: a page that says paid
    // places it in the same look.
    assert.deepEqual(result.advanced, ['paid', 'placed']);
    assert.equal(result.order.status, 'placed');
    assert.equal(provider.opens[0], order.statusUrl);
    assert.equal((await store.order(developerId, order.id)).observedAt !== null, true, 'the look is stamped');
  });

  it('recognizes the ways a store says the payment went through or failed', () => {
    assert.equal(readStatusText('Payment Successful').paid, true);
    assert.equal(readStatusText('Transaction successful').paid, true);
    assert.equal(readStatusText('Your booking is confirmed').placed, true);
    const declined = readStatusText('Your card was declined. Payment was not successful.');
    assert.equal(declined.unsuccessful, true);
    assert.equal(declined.paid, false);
    const negated = readStatusText('This order is not paid. Amount due ₦5,000.');
    assert.equal(negated.paid, false);
    assert.equal(readStatusText('This order is not yet paid.').paid, false);
    assert.equal(readStatusText('Payment is pending.').paid, false);
    assert.equal(readStatusText('Amount paid: ₦0.00. Balance due ₦5,000.').paid, false);
    const both = readStatusText('Payment received. Payment failed.');
    assert.equal(both.paid, false);
    assert.equal(both.unsuccessful, true);
  });

  it('does not treat another site’s frame as this order paid, and does not widen a shared host', async () => {
    const provider = new PageProvider();
    provider.text = 'Your cart is empty.';
    provider.frames = ['Payment received in full.'];
    provider.frameUrls = ['https://evil.example/paid'];
    const order = await browserOrder({ statusUrl: 'https://www.konga.com/orders/1008' });
    const result = await observeBrowserOrder({ store, provider, developerId, order, now: Date.now() });
    assert.equal(result.observed.paid, false);
    assert.deepEqual(result.advanced, []);
    const hostless = new PageProvider();
    hostless.text = 'Your cart is empty.';
    hostless.frames = ['Payment received in full.'];
    const blank = await observeOrderPage({
      provider: hostless,
      url: 'https://www.konga.com/orders/1008',
      userId: 'user-one',
      city: 'Enugu',
      device: 'desktop',
    });
    assert.equal(blank.observed.paid, false, 'a frame with no host is not the store saying paid');
    assert.equal(siteOf('shop.github.io'), 'shop.github.io');
    assert.equal(siteOf('www.konga.com'), 'konga.com');
    const shared = new PageProvider();
    await observeOrderPage({
      provider: shared,
      url: 'https://shop.github.io/orders/1',
      userId: 'user-one',
      city: 'Enugu',
      device: 'desktop',
    });
    assert.deepEqual(shared.allowlists[0], ['shop.github.io']);
  });

  it('reads the store’s checkout inside its frame and settles a handed-off booking', async () => {
    const provider = new PageProvider();
    provider.text = 'Genesis Cinemas — Booking';
    provider.frames = ['Payment Successful. Your booking is confirmed. Reference GEN123456'];
    provider.frameUrls = ['https://internet-ticketing.com/checkout'];
    const order = await browserOrder({ statusUrl: 'https://genesiscinemas.com/internet-ticketing/book' });
    const result = await observeBrowserOrder({ store, provider, developerId, order, now: Date.now() });
    assert.deepEqual(result.advanced, ['paid', 'placed']);
    assert.equal(result.order.status, 'placed');
    assert.equal(result.observed.unsuccessful, false);
    const allowed = provider.allowlists[0] ?? [];
    assert.ok(allowed.includes('genesiscinemas.com'), 'the store’s own site is allowed');
    assert.ok(allowed.includes('internet-ticketing.com'), 'the booking engine the page embeds is allowed');
  });

  it('moves two steps in one look when the page says paid and accepted', async () => {
    const provider = new PageProvider();
    provider.text = 'Payment received. Thank you for your order.';
    const order = await browserOrder();

    const result = await observeBrowserOrder({ store, provider, developerId, order, now: Date.now() });

    assert.deepEqual(result.advanced, ['paid', 'placed']);
    assert.equal(result.order.status, 'placed');
  });

  it('moves a placed order on to shipped with the carrier waybill', async () => {
    const provider = new PageProvider();
    const order = await browserOrder();
    await store.recordEvent(developerId, order.id, { type: 'payment_confirmed', actor: 'merchant' });
    await store.recordEvent(developerId, order.id, { type: 'merchant_confirmed', actor: 'merchant' });
    provider.text = 'Order #1008 dispatched. Tracking number: GIG1234567890 with GIG';

    const result = await observeBrowserOrder({
      store,
      provider,
      developerId,
      order: await store.order(developerId, order.id),
      now: Date.now(),
    });

    assert.equal(result.order.status, 'shipped');
    assert.ok(result.advanced.includes('shipped'));
    assert.equal(result.observed.tracking, 'GIG1234567890');
  });

  it('leaves an order alone when the page says nothing it can use', async () => {
    const provider = new PageProvider();
    provider.text = 'Your cart is empty.';
    const order = await browserOrder();

    const result = await observeBrowserOrder({ store, provider, developerId, order, now: Date.now() });

    assert.deepEqual(result.advanced, []);
    assert.equal(result.order.status, 'awaiting_user');
    assert.equal((await store.order(developerId, order.id)).observedAt !== null, true, 'a wasted look is still stamped');
  });

  it('records paid when the Nomba page says the payment went through', async () => {
    const order = await browserOrder({ statusUrl: 'https://checkout.nomba.com/checkout/abc' });
    const result = await observeBrowserOrder({
      store,
      developerId,
      order,
      now: Date.now(),
      readPayment: async () => ({ verdict: 'paid', evidence: 'Nomba said PAYMENT SUCCESSFUL.' }),
    });
    assert.deepEqual(result.advanced, ['paid', 'placed']);
    assert.equal(result.order.status, 'placed');
    assert.equal(result.observed.unsuccessful, false);
  });

  it('does not treat a missing checkout as a failed payment, and does record an unsuccessful one', async () => {
    const order = await browserOrder({ statusUrl: 'https://checkout.paystack.com/access-code' });
    const pending = await observeBrowserOrder({
      store,
      developerId,
      order,
      now: Date.now(),
      readPayment: async () => ({ verdict: 'pending', evidence: 'Nomba has no order for that checkout yet.' }),
    });
    assert.deepEqual(pending.advanced, []);
    assert.equal(pending.order.status, 'awaiting_user');

    const failed = await observeBrowserOrder({
      store,
      developerId,
      order: await store.order(developerId, order.id),
      now: Date.now(),
      readPayment: async () => ({ verdict: 'failed', evidence: 'Paystack said abandoned.' }),
    });
    assert.deepEqual(failed.advanced, ['failed']);
    assert.equal(failed.order.status, 'failed');
    assert.equal(failed.observed.unsuccessful, true);
  });

  it('refuses an order with no page of its own', async () => {
    const order = await browserOrder({ statusUrl: null });
    await assert.rejects(
      observeBrowserOrder({ store, provider: new PageProvider(), developerId, order, now: Date.now() }),
      /no status page/,
    );
  });
});

describe('the worker reading pages on its own', () => {
  it('advances a due order and tells the developer', async () => {
    const provider = new PageProvider();
    provider.text = 'Order #1008 is paid. Payment received in full.';
    const order = await browserOrder();
    await store.setWebhookUrl(developerId, 'https://shop.example/hook');
    const worker = new Worker({
      store,
      registry: new AdapterRegistry(),
      userSalt,
      browser: provider,
    });

    const report = await worker.tick();

    assert.ok(report.observed >= 1);
    assert.equal((await store.order(developerId, order.id)).status, 'placed');
    const queued = await store.pendingDeliveries(Date.now() + 1, 50);
    assert.ok(queued.some((delivery) => delivery.payload.includes(order.id)), 'the developer hears about it');
  });

  it('counts a page that throws and leaves the order where it stood', async () => {
    const order = await browserOrder();
    const broken: BrowserProvider = {
      async run() {
        throw new Error('page_unavailable');
      },
    };
    const seen: number[] = [];
    const worker = new Worker({
      store,
      registry: new AdapterRegistry(),
      userSalt,
      browser: broken,
      onObserve: (report) => seen.push(report.failed),
    });
    await store.markOrderObserved(order.id, 0);

    const report = await worker.tick();

    assert.ok(report.observed === 0);
    assert.ok(seen.some((failed) => failed >= 1), 'the failure is reported, not silent');
    assert.equal((await store.order(developerId, order.id)).status, 'awaiting_user');
  });

  it('reads nothing at all when no browser is configured', async () => {
    const order = await browserOrder();
    await store.markOrderObserved(order.id, 0);
    const worker = new Worker({ store, registry: new AdapterRegistry(), userSalt });

    const report = await worker.tick();

    assert.equal(report.observed, 0);
    assert.equal((await store.order(developerId, order.id)).status, 'awaiting_user');
  });
});
