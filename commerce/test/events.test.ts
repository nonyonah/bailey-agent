import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_TYPES, usageEvent } from '../src/core/events.ts';
import { parseMoney } from '../src/core/money.ts';

const SALT = 'x'.repeat(40);

describe('usage events', async () => {
  it('keeps a salted hash instead of the caller reference', async () => {
    const event = usageEvent(
      {
        developerId: 'dev_' + 'a'.repeat(24),
        source: 'sdk',
        userRef: 'photon:+2348000000000',
        type: 'search',
        merchant: 'jumia',
      },
      SALT,
    );
    assert.match(event.end_user_hash, /^u_[A-Za-z0-9_-]{22}$/);
    assert.ok(!JSON.stringify(event).includes('2348000000000'));
  });

  it('hashes the same reference the same way and different salts differently', async () => {
    const input = {
      developerId: 'dev_' + 'a'.repeat(24),
      source: 'rest' as const,
      userRef: 'buyer-7',
      type: 'quote' as const,
      merchant: 'jumia',
    };
    assert.equal(usageEvent(input, SALT).end_user_hash, usageEvent(input, SALT).end_user_hash);
    assert.notEqual(usageEvent(input, SALT).end_user_hash, usageEvent(input, 'y'.repeat(40)).end_user_hash);
  });

  it('refuses a smuggled personal field anywhere in the event', async () => {
    const input = {
      developerId: 'dev_' + 'a'.repeat(24),
      source: 'sdk' as const,
      userRef: 'buyer-7',
      type: 'order_created' as const,
      merchant: 'jumia',
      amount: { ...parseMoney('10.00', 'NGN'), name: 'Ada' },
    } as unknown as Parameters<typeof usageEvent>[0];
    assert.throws(() => usageEvent(input, SALT), /field not allowed: amount.name/);
  });

  it('carries only the closed set of fields', async () => {
    const event = usageEvent(
      {
        developerId: 'dev_' + 'a'.repeat(24),
        source: 'bailey',
        userRef: 'buyer-7',
        type: 'paid',
        merchant: 'jumia',
        orderId: 'ord_' + 'b'.repeat(24),
        amount: parseMoney('10.00', 'NGN'),
        status: 'paid',
      },
      SALT,
      new Date('2026-12-04T10:00:00Z'),
    );
    assert.deepEqual(Object.keys(event).sort(), [
      'amount',
      'developer_id',
      'end_user_hash',
      'merchant',
      'order_id',
      'source',
      'status',
      'timestamp',
      'type',
    ]);
    assert.equal(event.timestamp, '2026-12-04T10:00:00.000Z');
  });

  it('refuses unknown sources, types, statuses and amounts', async () => {
    const base = {
      developerId: 'dev_' + 'a'.repeat(24),
      source: 'sdk' as const,
      userRef: 'buyer-7',
      type: 'search' as const,
      merchant: 'jumia',
    };
    assert.throws(() => usageEvent({ ...base, source: 'telegram' as never }, SALT), /unknown source/);
    assert.throws(() => usageEvent({ ...base, type: 'viewed' as never }, SALT), /unknown event type/);
    assert.throws(() => usageEvent({ ...base, status: 'refunded' as never }, SALT), /unknown order status/);
    assert.throws(() => usageEvent({ ...base, merchant: '' }, SALT), /merchant required/);
    assert.throws(() => usageEvent({ ...base, developerId: '' }, SALT), /developer id/);
    assert.throws(
      () => usageEvent({ ...base, amount: { currency: 'NGN', units: 1.5 } }, SALT),
      /positive units/,
    );
    assert.throws(() => usageEvent(base, 'short'), /salt/);
    assert.equal(EVENT_TYPES.includes('placed'), true);
  });
});
