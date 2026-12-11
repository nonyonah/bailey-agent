import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { orderUpdatedPayload, sign, verify, WebhookSender } from '../src/api/webhooks.ts';
import type { Caps } from '../src/core/limits.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const caps: Caps = {
  perOrder: naira('50000.00'),
  daily: naira('100000.00'),
  weekly: naira('300000.00'),
  monthly: naira('1000000.00'),
};
const secret = 's'.repeat(32);

let store: Store;
let directory: string;
let developerId: string;
let orderId: string;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-webhooks-'));
  store = new Store(path.join(directory, 'commerce', 'test.db'));
  const developer = await store.registerDeveloper({ name: 'Hooked', webhookUrl: 'https://hooks.example.test/bailey', webhookSecretId: 'dev-one' });
  developerId = developer.id;
  const order = await store.createOrder(
    {
      developerId,
      merchant: 'jumia',
      quoteId: 'qte_' + 'a'.repeat(24),
      termsHash: 'terms-one',
      title: 'Generic Notebook A5',
      quantity: 1,
      total: naira('5200.00'),
      maxSpend: naira('6000.00'),
      userRefHash: 'u_hash',
      idempotencyKey: 'hook-key-1',
    },
    caps,
  );
  orderId = order.id;
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('webhook signatures', async () => {
  const body = JSON.stringify({ hello: 'world' });

  it('accepts its own signature and refuses a changed body', async () => {
    const header = sign(secret, body);
    assert.equal(verify(secret, body, header), true);
    assert.equal(verify(secret, body + ' ', header), false);
    assert.equal(verify('t'.repeat(32), body, header), false);
  });

  it('refuses a stale timestamp and a malformed header', async () => {
    const header = sign(secret, body, Date.now() - 3_600_000);
    assert.equal(verify(secret, body, header), false);
    assert.equal(verify(secret, body, 'v1=deadbeef'), false);
    assert.equal(verify(secret, body, ''), false);
    assert.equal(verify(secret, body, 't=abc,v1=deadbeef'), false);
  });

  it('requires a secret long enough to matter', async () => {
    assert.throws(() => sign('short', body), /too short/);
  });
});

describe('order.updated deliveries', async () => {
  it('enqueues one delivery per order and status', async () => {
    const payload = orderUpdatedPayload(await store.order(developerId, orderId));
    const first = await store.enqueueDelivery(orderId, 'awaiting_user', 'https://hooks.example.test/bailey', payload);
    const second = await store.enqueueDelivery(orderId, 'awaiting_user', 'https://hooks.example.test/bailey', payload);
    assert.equal(first, second);
    assert.equal(((await store.pendingDeliveries(Date.now(), 10))).filter((entry) => entry.id === first).length, 1);
  });

  it('signs the body it posts and marks the delivery done on 2xx', async () => {
    const calls: Array<{ url: string; body: string; signature: string }> = [];
    const sender = new WebhookSender({
      store,
      resolveSecret: () => secret,
      fetchImpl: (async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(url), body: String(init?.body), signature: headers.get('x-bailey-signature') ?? '' });
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });
    const attempts = await sender.deliverDue(10);
    assert.equal(attempts[0]?.outcome, 'delivered');
    assert.equal(calls.length, 1);
    assert.equal(verify(secret, calls[0]?.body ?? '', calls[0]?.signature ?? ''), true);
    assert.equal(((await store.pendingDeliveries(Date.now(), 10))).length, 0);
  });

  it('retries a 500 with backoff and stops for good on a 410', async () => {
    const payload = orderUpdatedPayload(await store.order(developerId, orderId));
    await store.enqueueDelivery(orderId, 'awaiting_user', 'https://hooks.example.test/bailey', payload);
    await store.enqueueDelivery(orderId, 'paid', 'https://hooks.example.test/bailey', payload);

    let status = 503;
    const sender = new WebhookSender({
      store,
      resolveSecret: () => secret,
      fetchImpl: (async () => new Response('', { status })) as typeof fetch,
    });
    const retried = await sender.deliverDue(10);
    assert.ok(retried.every((attempt) => attempt.outcome === 'retry'));
    // Backoff keeps it out of the next pass.
    assert.equal(((await store.pendingDeliveries(Date.now(), 10))).length, 0);

    status = 410;
    const soon = Date.now() + 3_600_000;
    const stopped = await sender.deliverDue(10);
    assert.deepEqual(stopped, []);
    const later = new WebhookSender({
      store,
      resolveSecret: () => secret,
      fetchImpl: (async () => new Response('', { status: 410 })) as typeof fetch,
      now: () => soon,
    });
    const attempts = await later.deliverDue(10);
    assert.ok(attempts.length >= 1);
    assert.ok(attempts.every((attempt) => attempt.outcome === 'stopped'));
  });

  it('stops when no secret is configured instead of sending unsigned', async () => {
    const payload = orderUpdatedPayload(await store.order(developerId, orderId));
    await store.enqueueDelivery(orderId, 'placed', 'https://hooks.example.test/bailey', payload);
    let called = false;
    const sender = new WebhookSender({
      store,
      resolveSecret: () => null,
      fetchImpl: (async () => {
        called = true;
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });
    const attempts = await sender.deliverDue(10);
    assert.equal(called, false);
    assert.ok(attempts.every((attempt) => attempt.outcome === 'stopped'));
  });

  it('never posts the developer a payload with personal fields', async () => {
    const payload = orderUpdatedPayload(await store.order(developerId, orderId));
    assert.ok(!/phone|email|address|cvv|card|name":/i.test(payload));
  });
});
