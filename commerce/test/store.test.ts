import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, type Developer } from '../src/core/store.ts';
import { openDb } from '../src/core/db.ts';
import { approvalCovers } from '../src/core/order.ts';
import { parseMoney } from '../src/core/money.ts';
import { assertCaps, type Caps } from '../src/core/limits.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const caps: Caps = {
  perOrder: naira('50000.00'),
  daily: naira('100000.00'),
  weekly: naira('300000.00'),
  monthly: naira('1000000.00'),
};
const salt = 's'.repeat(40);

let store: Store;
let directory: string;
let developer: Developer;
let counter = 0;

function orderInput(overrides: Partial<Parameters<Store['createOrder']>[0]> = {}) {
  counter += 1;
  return {
    developerId: developer.id,
    merchant: 'jumia',
    quoteId: 'qte_' + 'a'.repeat(24),
    termsHash: 'terms-' + counter,
    title: 'Generic Notebook A5',
    quantity: 1,
    total: naira('5200.00'),
    maxSpend: naira('6000.00'),
    userRefHash: store.userRefHash('buyer-' + counter, salt),
    idempotencyKey: 'key-' + counter,
    ...overrides,
  };
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-store-'));
  store = new Store(path.join(directory, 'commerce', 'test.db'));
  const created = await store.registerDeveloper({ name: 'Test developer', testMode: true });
  developer = created;
  (developer as { apiKey?: string }).apiKey = created.apiKey;
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('developers and keys', async () => {
  it('stores only a hash of the api key and resolves it', async () => {
    const key = (developer as { apiKey?: string }).apiKey as string;
    const found = await store.developerByKey(key);
    assert.equal(found?.id, developer.id);
    assert.equal(await store.developerByKey('bc_live_' + 'x'.repeat(30)), null);
    assert.equal(await store.developerByKey('short'), null);
  });

  it('refuses a webhook url that is not https', async () => {
    await assert.rejects(() => store.registerDeveloper({ name: 'bad', webhookUrl: 'http://example.test/hook' }), /https/);
  });
});

describe('caps and reservations', async () => {
  it('requires ordered ceilings', async () => {
    assert.throws(
      () => assertCaps({ ...caps, perOrder: naira('200000.00') }),
      /per-order cap cannot exceed the daily cap/,
    );
    assert.throws(() => assertCaps({ ...caps, daily: naira('3000000.00') }), /daily cap cannot exceed the weekly cap/);
  });

  it('refuses a quote above the per-order cap', async () => {
    await assert.rejects(() => store.createOrder(orderInput({ total: naira('90000.00'), maxSpend: naira('90000.00') }), caps),
      /per-order cap/,
    );
  });

  it('refuses a max_spend below the page total', async () => {
    await assert.rejects(() => store.createOrder(orderInput({ total: naira('5200.00'), maxSpend: naira('5000.00') }), caps),
      /above the max_spend ceiling/,
    );
  });

  it('holds a ceiling and refuses the next order that would pass the daily cap', async () => {
    const before = (await store.spend(developer.id, 'NGN'))[0]?.units ?? 0;
    const first = await store.createOrder(orderInput({ maxSpend: naira('40000.00'), total: naira('5200.00') }), caps);
    assert.equal((await store.spend(developer.id, 'NGN'))[0]?.units, before + 4_000_000);
    await store.createOrder(orderInput({ maxSpend: naira('40000.00'), total: naira('5200.00') }), caps);
    await assert.rejects(() => store.createOrder(orderInput({ maxSpend: naira('40000.00'), total: naira('5200.00') }), caps),
      (error: Error & { code?: string }) => error.code === 'spend_cap' && /daily spend cap/.test(error.message),
    );
    // The refused order left no hold behind.
    assert.equal((await store.spend(developer.id, 'NGN'))[0]?.units, before + 8_000_000);
    await store.recordEvent(developer.id, first.id, { type: 'cancelled', actor: 'human' }, { now: Date.now() });
    assert.equal((await store.spend(developer.id, 'NGN'))[0]?.units, before + 4_000_000);
  });

  it('is idempotent on the developer key and refuses a different order under the same key', async () => {
    const input = orderInput();
    const first = await store.createOrder(input, caps);
    const again = await store.createOrder(input, caps);
    assert.equal(again.id, first.id);
    await assert.rejects(() => store.createOrder({ ...input, termsHash: 'other-terms' }, caps), /different order/);
    await assert.rejects(() => store.createOrder({ ...input, maxSpend: naira('7000.00') }, caps), /different order/);
  });

  it('names the orders holding the cap when a new order is refused', async () => {
    const shopper = await store.registerDeveloper({ name: 'cap namer' });
    const first = await store.createOrder(orderInput({ developerId: shopper.id, title: 'Pikachu plush toy', maxSpend: naira('40000.00'), total: naira('39000.00') }), caps);
    await store.recordEvent(shopper.id, first.id, { type: 'approval_opened', actor: 'system' });
    const second = await store.createOrder(orderInput({ developerId: shopper.id, title: 'Flight to Lagos', maxSpend: naira('40000.00'), total: naira('39000.00') }), caps);
    await assert.rejects(
      () => store.createOrder(orderInput({ developerId: shopper.id, title: 'Third order', maxSpend: naira('40000.00'), total: naira('39000.00') }), caps),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'spend_cap');
        assert.match(error.message, /held by/);
        assert.match(error.message, new RegExp(first.id));
        assert.match(error.message, /Pikachu plush toy/);
        assert.match(error.message, /awaiting_user/);
        const held = error.details?.held_by as Array<{ order_id: string; title: string; amount: { units: number; currency: string } }>;
        assert.equal(held.length, 2);
        assert.equal(held[0]?.order_id, second.id, 'newest first');
        assert.deepEqual(held[0]?.amount, { currency: 'NGN', units: 4_000_000 });
        return true;
      },
    );
  });

  it('ends an unpaid order that waited too long and releases its hold', async () => {
    const shopper = await store.registerDeveloper({ name: 'stale shopper' });
    const t0 = Date.now();
    const first = await store.createOrder(orderInput({ developerId: shopper.id, maxSpend: naira('40000.00'), total: naira('39000.00') }), caps, t0);
    await store.recordEvent(shopper.id, first.id, { type: 'approval_opened', actor: 'system' }, { now: t0 });
    // Three hours later the order is still waiting on a person who never paid:
    // the next order ends it and takes the cap it was holding.
    const later = t0 + 3 * 60 * 60_000;
    const second = await store.createOrder(orderInput({ developerId: shopper.id, maxSpend: naira('40000.00'), total: naira('39000.00') }), caps, later);
    assert.equal((await store.order(shopper.id, first.id)).status, 'failed');
    assert.equal((await store.order(shopper.id, second.id)).status, 'quoted');
    const held = (await store.spend(shopper.id, 'NGN', later))[0]?.units ?? 0;
    assert.equal(held, 4_000_000, 'only the new order holds anything');
  });

  it('keeps the hold of an order whose payment instruction is still live', async () => {
    const shopper = await store.registerDeveloper({ name: 'live instruction' });
    const t0 = Date.now();
    const first = await store.createOrder(orderInput({ developerId: shopper.id, maxSpend: naira('50000.00'), total: naira('49000.00') }), caps, t0);
    await store.recordEvent(shopper.id, first.id, { type: 'approval_opened', actor: 'system' }, { now: t0 });
    await store.recordEvent(shopper.id, first.id, { type: 'approval_verified', actor: 'human' }, {
      now: t0,
      approval: { challengeId: 'apt_1', verifiedAt: t0, termsHash: first.termsHash },
    });
    await store.recordPayment(shopper.id, first.id, {
      rail: 'bank_transfer',
      reference: first.id,
      bank: 'Test Bank',
      accountName: 'PAYSTACK CHECKOUT',
      accountNumber: '1231051389',
      amount: first.total,
      expiresAt: t0 + 5 * 60 * 60_000,
      createdAt: t0,
    }, t0);
    const later = t0 + 3 * 60 * 60_000;
    // The instruction still has two hours to run, so the hold stands and the
    // next order that would pass the daily cap is refused.
    await store.createOrder(orderInput({ developerId: shopper.id, maxSpend: naira('50000.00'), total: naira('49000.00') }), caps, later);
    await assert.rejects(
      () => store.createOrder(orderInput({ developerId: shopper.id, maxSpend: naira('50000.00'), total: naira('49000.00') }), caps, later),
      (error: Error & { code?: string }) => error.code === 'spend_cap',
    );
    assert.equal((await store.order(shopper.id, first.id)).status, 'awaiting_user');
  });
});

describe('a dollar quote against naira caps', async () => {
  const dollars = (value: string) => parseMoney(value, 'USD');
  const usd = (overrides: Partial<Parameters<Store['createOrder']>[0]> = {}) => orderInput({
    total: dollars('30.72'),
    maxSpend: dollars('31.00'),
    ...overrides,
  });

  it('holds a USD order against the naira ceiling at the stated rate', async () => {
    const shopper = await store.registerDeveloper({ name: 'dollar shopper' });
    const created = await store.createOrder(usd({ developerId: shopper.id }), caps);
    assert.equal(created.total.currency, 'USD');
    assert.deepEqual(created.maxSpend, { currency: 'USD', units: 3_100 });
    // $31.00 at 1,600 naira per dollar is ₦49,600 — under the ₦50,000 per-order cap.
    const nairaSpend = await store.spend(shopper.id, 'NGN');
    assert.equal(nairaSpend.find((entry) => entry.window === 'daily')?.units, 4_960_000);
    const dollarSpend = await store.spend(shopper.id, 'USD');
    assert.equal(dollarSpend.find((entry) => entry.window === 'daily')?.units, 3_100);
  });

  it('refuses a USD max_spend above the naira per-order cap, naming both figures', async () => {
    const shopper = await store.registerDeveloper({ name: 'dollar shopper over' });
    await assert.rejects(
      () => store.createOrder(usd({ developerId: shopper.id, maxSpend: dollars('35.00') }), caps),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, 'spend_cap');
        // The cap, its currency, and the converted figure the person can act on.
        assert.match(error.message, /35\.00 USD is above the per-order cap of 50000\.00 NGN \(56000\.00 NGN at 1600 naira per dollar\)/);
        assert.deepEqual(error.details?.cap, { currency: 'NGN', units: 5_000_000 });
        assert.deepEqual(error.details?.converted, { currency: 'NGN', units: 5_600_000 });
        return true;
      },
    );
    // The per-order cap can be met without touching the store: $30.72 fits in ₦50,000.
    const under = await store.createOrder(usd({ developerId: shopper.id, total: dollars('30.72'), maxSpend: dollars('31.25') }), caps);
    assert.equal(under.maxSpend.units, 3_125);
  });

  it('refuses a max_spend in another currency than the quote, naming the quote currency', async () => {
    await assert.rejects(
      () => store.createOrder(usd({ total: dollars('30.72'), maxSpend: naira('50000.00') }), caps),
      /max_spend must be in USD, the currency the quote priced, not NGN/,
    );
  });

  it('counts dollar orders against the naira rolling windows', async () => {
    const shopper = await store.registerDeveloper({ name: 'dollar shopper window' });
    await store.createOrder(usd({ developerId: shopper.id }), caps);
    await store.createOrder(usd({ developerId: shopper.id }), caps);
    // Two $31.00 holds are ₦99,200 of the ₦100,000 daily cap; a third breaks it.
    await assert.rejects(
      () => store.createOrder(usd({ developerId: shopper.id }), caps),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'spend_cap');
        assert.match(error.message, /daily spend cap of 100000\.00 NGN would be exceeded/);
        assert.match(error.message, /99200\.00 NGN already held plus 49600\.00 NGN/);
        return true;
      },
    );
  });
});

describe('order lifecycle', async () => {
  it('keeps orders inside their developer and refuses an unknown id', async () => {
    const created = await store.registerDeveloper({ name: 'Someone else' });
    const mine = await store.createOrder(orderInput(), caps);
    await assert.rejects(() => store.order(created.id, mine.id), /order not found/);
    await assert.rejects(() => store.order(developer.id, 'ord_' + '0'.repeat(24)), /order not found/);
  });

  it('refuses payment before a verified approval and settles at the page total', async () => {
    const order = await store.createOrder(orderInput(), caps);
    const before = (await store.spend(developer.id, 'NGN'))[0]?.units ?? 0;
    await store.recordEvent(developer.id, order.id, { type: 'approval_opened', actor: 'system' });
    await assert.rejects(() => store.recordEvent(developer.id, order.id, { type: 'payment_confirmed', actor: 'rail' }),
      /verified approval/,
    );
    await store.recordEvent(developer.id, order.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'apt_' + 'b'.repeat(24), verifiedAt: Date.now(), termsHash: order.termsHash },
    });
    const paid = await store.recordEvent(developer.id, order.id, { type: 'payment_confirmed', actor: 'rail' }, { receipt: 'rcpt-1' });
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, 'rcpt-1');
    // The hold shrinks from the ceiling to what the page actually charged.
    assert.equal((await store.spend(developer.id, 'NGN'))[0]?.units, before - 600_000 + 520_000);
    const placed = await store.recordEvent(developer.id, order.id, { type: 'merchant_confirmed', actor: 'merchant' });
    assert.equal(placed.status, 'placed');
  });

  it('keeps a settled charge spent when the order later fails', async () => {
    const order = await store.createOrder(orderInput(), caps);
    await store.recordEvent(developer.id, order.id, { type: 'approval_opened', actor: 'system' });
    await store.recordEvent(developer.id, order.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'apt_' + 'c'.repeat(24), verifiedAt: Date.now(), termsHash: order.termsHash },
    });
    await store.recordEvent(developer.id, order.id, { type: 'payment_confirmed', actor: 'rail' }, { receipt: 'rcpt-2' });
    const afterPaid = (await store.spend(developer.id, 'NGN'))[0]?.units ?? 0;
    const failed = await store.recordEvent(developer.id, order.id, { type: 'failed', actor: 'merchant' });
    assert.equal(failed.status, 'failed');
    // Money moved: the daily window must keep counting it.
    assert.equal((await store.spend(developer.id, 'NGN'))[0]?.units, afterPaid);
  });

  it('records an event against an identity the order already holds', async () => {
    const order = await store.createOrder(orderInput(), caps);
    const event = await store.recordUsage(
      { developerId: developer.id, source: 'rest', userRefHash: order.userRefHash, type: 'approved', merchant: 'jumia', orderId: order.id },
      salt,
    );
    assert.equal(event.end_user_hash, order.userRefHash);
    await assert.rejects(() => store.recordUsage({ developerId: developer.id, source: 'rest', type: 'approved', merchant: 'jumia' }, salt),
      /user reference or its hash/,
    );
  });

  it('clears an approval when the total changes without terms it can bind to', async () => {
    const order = await store.createOrder(orderInput(), caps);
    await store.recordEvent(developer.id, order.id, { type: 'approval_opened', actor: 'system' });
    await store.recordEvent(developer.id, order.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'apt_' + 'd'.repeat(24), verifiedAt: Date.now(), termsHash: order.termsHash },
    });
    assert.equal(approvalCovers(await store.order(developer.id, order.id)), true);
    // A changed total with new terms no longer matches the approval for the old ones.
    await store.updateOrderTotal(developer.id, order.id, naira('5500.00'), Date.now(), 'terms-new');
    const repriced = await store.order(developer.id, order.id);
    assert.equal(repriced.termsHash, 'terms-new');
    assert.equal(approvalCovers(repriced), false, 'the old approval does not cover the new terms');
    // Without any terms hash to bind, the approval is cleared outright rather
    // than falling back to the order’s current terms.
    await store.updateOrderTotal(developer.id, order.id, naira('5600.00'), Date.now());
    const cleared = await store.order(developer.id, order.id);
    assert.equal(cleared.approval?.termsHash, '', 'an approval with no terms hash never falls back to the current terms');
    assert.equal(approvalCovers(cleared), false);
  });

  it('backfills an approval terms hash on a database made before the column existed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'commerce-legacy-'));
    try {
      const file = path.join(dir, 'legacy.db');
      const first = new Store(file);
      const dev = await first.registerDeveloper({ name: 'Legacy', testMode: true });
      const order = await first.createOrder(orderInput({ developerId: dev.id }), caps);
      await first.recordEvent(dev.id, order.id, { type: 'approval_opened', actor: 'system' });
      await first.recordEvent(dev.id, order.id, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'apt_' + 'e'.repeat(24), verifiedAt: Date.now(), termsHash: order.termsHash },
      });
      await first.close();
      const raw = openDb(file);
      // A database made before the column existed stored the approval without it.
      await raw.query('ALTER TABLE orders DROP COLUMN approval_terms_hash');
      await raw.close();
      // The next boot adds the column once and binds the legacy approval to the
      // terms it was given for.
      const reopened = new Store(file);
      try {
        const migrated = await reopened.order(dev.id, order.id);
        assert.equal(migrated.approval?.termsHash, migrated.termsHash);
        assert.equal(approvalCovers(migrated), true);
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never revives an approval that was cleared when the process restarts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'commerce-cleared-'));
    try {
      const file = path.join(dir, 'cleared.db');
      const first = new Store(file);
      const dev = await first.registerDeveloper({ name: 'Cleared', testMode: true });
      const order = await first.createOrder(orderInput({ developerId: dev.id }), caps);
      await first.recordEvent(dev.id, order.id, { type: 'approval_opened', actor: 'system' });
      await first.recordEvent(dev.id, order.id, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'apt_' + 'f'.repeat(24), verifiedAt: Date.now(), termsHash: order.termsHash },
      });
      // A changed total with no terms to bind it clears the approval outright.
      await first.updateOrderTotal(dev.id, order.id, naira('5600.00'), Date.now());
      assert.equal(approvalCovers(await first.order(dev.id, order.id)), false);
      await first.close();
      const reopened = new Store(file);
      try {
        const after = await reopened.order(dev.id, order.id);
        assert.equal(after.approval?.termsHash, '', 'the cleared approval keeps no terms hash across a restart');
        assert.equal(approvalCovers(after), false, 'a restart never revives a cleared approval');
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an agent or merchant the rail’s own step', async () => {
    const order = await store.createOrder(orderInput(), caps);
    await assert.rejects(() => store.recordEvent(developer.id, order.id, { type: 'payment_confirmed', actor: 'merchant' }),
      /cannot record/,
    );
    // A rail event raised while the order is still quoted is refused by the machine itself.
    await assert.rejects(() => store.recordEvent(developer.id, order.id, { type: 'failed', actor: 'merchant' }),
      /may not record failed on a quoted order/,
    );
  });
});

describe('quotes and usage', async () => {
  it('forgets an expired quote', async () => {
    await store.rememberQuote(
      developer.id,
      'qte_' + 'c'.repeat(24),
      {
        merchant: 'jumia',
        itemId: 'jumia:' + 'a'.repeat(24),
        title: 'Generic Notebook A5',
        quantity: 1,
        unitPrice: naira('5200.00'),
        subtotal: naira('5200.00'),
        fees: { delivery: naira('1500.00'), service: naira('0.01'), other: [] },
        total: naira('6700.00'),
        totalIsFinal: true,
        paymentMethod: 'merchant_checkout',
        mode: 'handoff',
        delivery: { summary: 'Lagos', targetHash: 'h' },
        createdAt: Date.now(),
        expiresAt: Date.now() + 1_000,
      },
      Date.now(),
    );
    await store.quote(developer.id, 'qte_' + 'c'.repeat(24));
    await assert.rejects(() => store.quote(developer.id, 'qte_' + 'c'.repeat(24), Date.now() + 5_000), /expired/);
    await assert.rejects(() => store.quote(developer.id, 'qte_' + 'd'.repeat(24)), /not found/);
  });

  it('stores events with a salted hash and answers the operator queries', async () => {
    for (const type of ['search', 'quote', 'order_created', 'approved', 'paid', 'placed'] as const) {
      await store.recordUsage(
        { developerId: developer.id, source: 'bailey', userRef: 'photon:+2348000000000', type, merchant: 'jumia' },
        salt,
      );
    }
    const events = await store.events(developer.id);
    assert.ok(events.length >= 6);
    assert.ok(events.every((event) => /^u_[A-Za-z0-9_-]{22}$/.test(event.end_user_hash)));
    assert.ok(!JSON.stringify(events).includes('2348000000000'));

    assert.equal(await store.activeDevelopers(30), 1);
    assert.equal(await store.consumers('bailey', 'week'), 1);
    const funnel = await store.funnel(developer.id);
    assert.deepEqual(funnel.map((stage) => stage.stage), ['search', 'quote', 'order_created', 'approved', 'paid', 'placed']);
    assert.ok(funnel.every((stage) => stage.count >= 1));
    const byStatus = await store.ordersByStatus(developer.id);
    assert.ok(byStatus.some((row) => row.status === 'quoted'));
    const success = await store.merchantSuccessRate();
    assert.equal(success[0]?.merchant, 'jumia');
    assert.ok((success[0]?.rate ?? 0) > 0);
  });

  it('keeps the Crossmint saved card apart from the other vaults user ids', async () => {
    const hash = 'u_crossmint_card_test';
    assert.equal(await store.crossmintCard(hash), null);
    await store.linkVaultUser({ userRefHash: hash, userId: 'usr_agentcard_1', testMode: false });
    await store.linkCrossmintCard({ userRefHash: hash, paymentMethodId: 'pm_1', at: 1_000 });
    assert.deepEqual(await store.crossmintCard(hash), { paymentMethodId: 'pm_1', linkedAt: 1_000, email: null, countryCode: null });
    assert.equal((await store.vaultUser(hash))?.userId, 'usr_agentcard_1');
    await store.linkCrossmintCard({ userRefHash: hash, paymentMethodId: 'pm_2', at: 2_000 });
    assert.deepEqual(await store.crossmintCard(hash), { paymentMethodId: 'pm_2', linkedAt: 2_000, email: null, countryCode: null });
  });
});
