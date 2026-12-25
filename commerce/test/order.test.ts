import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, recordApproval, transition, type Order, type OrderEvent } from '../src/core/order.ts';

const TERMS = 'terms-hash-one';

function order(status: Order['status'], approval: Order['approval'] = null): Order {
  return {
    id: 'ord_' + 'a'.repeat(24),
    developerId: 'dev_' + 'b'.repeat(24),
    merchant: 'jumia',
    quoteId: 'qte_' + 'c'.repeat(24),
    status,
    termsHash: TERMS,
    approval,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

const verified = { challengeId: 'apt_' + 'd'.repeat(24), verifiedAt: 2_000, termsHash: TERMS };

describe('order state machine', async () => {
  it('walks the happy path in order', async () => {
    let current = transition(order('quoted'), { type: 'approval_opened', actor: 'system' }, 1_100);
    assert.equal(current.status, 'awaiting_user');
    current = recordApproval(current, verified, 2_000);
    assert.equal(current.status, 'awaiting_user');
    current = transition(current, { type: 'payment_confirmed', actor: 'rail', termsHash: TERMS }, 3_000);
    assert.equal(current.status, 'paid');
    current = transition(current, { type: 'merchant_confirmed', actor: 'merchant' }, 4_000);
    assert.equal(current.status, 'placed');
    current = transition(current, { type: 'shipment_confirmed', actor: 'merchant' }, 5_000);
    assert.equal(current.status, 'shipped');
  });

  it('refuses payment before a verified approval', async () => {
    const awaiting = transition(order('quoted'), { type: 'approval_opened', actor: 'system' });
    assert.throws(
      () => transition(awaiting, { type: 'payment_confirmed', actor: 'rail', termsHash: TERMS }),
      /before a verified approval/,
    );
  });

  it('lets a self-pays order confirm payment without a passkey approval of ours', async () => {
    const awaiting = transition({ ...order('quoted'), selfPays: true }, { type: 'approval_opened', actor: 'system' });
    const paid = transition(awaiting, { type: 'payment_confirmed', actor: 'merchant' }, 3_000);
    assert.equal(paid.status, 'paid');
    const placed = transition(paid, { type: 'merchant_confirmed', actor: 'merchant' }, 4_000);
    assert.equal(placed.status, 'placed');
  });

  it('refuses an approval that describes different terms', async () => {
    const awaiting = transition(order('quoted'), { type: 'approval_opened', actor: 'system' });
    assert.throws(
      () => recordApproval(awaiting, { ...verified, termsHash: 'other' }),
      /terms do not match/,
    );
    assert.throws(
      () => transition({ ...awaiting, approval: { ...verified, termsHash: 'other' } }, {
        type: 'payment_confirmed',
        actor: 'rail',
      }),
      /before a verified approval/,
    );
  });

  it('lets only a rail or the merchant confirm payment, and only a merchant confirm placement', async () => {
    const awaiting = recordApproval(transition(order('quoted'), { type: 'approval_opened', actor: 'system' }), verified);
    for (const actor of ['human', 'system'] as const) {
      assert.throws(() => transition(awaiting, { type: 'payment_confirmed', actor }), /may not record/);
    }
    // A merchant confirms payment it did not take when the person paid it directly,
    // as a bank-transfer order does: the store's own page is the only witness.
    assert.equal(transition(awaiting, { type: 'payment_confirmed', actor: 'merchant' }).status, 'paid');
    const paid = transition(awaiting, { type: 'payment_confirmed', actor: 'rail' });
    for (const actor of ['human', 'rail', 'system'] as const) {
      assert.throws(() => transition(paid, { type: 'merchant_confirmed', actor }), /may not record/);
    }
  });

  it('refuses an event that carries a different terms hash', async () => {
    const awaiting = recordApproval(transition(order('quoted'), { type: 'approval_opened', actor: 'system' }), verified);
    assert.throws(
      () => transition(awaiting, { type: 'payment_confirmed', actor: 'rail', termsHash: 'other' }),
      /terms do not match/,
    );
  });

  it('records approval once, and only while awaiting the user', async () => {
    const awaiting = transition(order('quoted'), { type: 'approval_opened', actor: 'system' });
    const approved = recordApproval(awaiting, verified);
    assert.throws(() => recordApproval(approved, verified), /already carries/);
    assert.throws(() => recordApproval(order('quoted'), verified), /awaiting the user/);
    assert.throws(() => recordApproval(awaiting, { ...verified, verifiedAt: 0 }), /timestamp/);
  });

  it('treats shipped, failed and cancelled as final', async () => {
    const events: OrderEvent[] = [
      { type: 'approval_opened', actor: 'system' },
      { type: 'payment_confirmed', actor: 'rail' },
      { type: 'merchant_confirmed', actor: 'merchant' },
      { type: 'shipment_confirmed', actor: 'merchant' },
      { type: 'failed', actor: 'system' },
      { type: 'cancelled', actor: 'human' },
    ];
    for (const status of ['shipped', 'failed', 'cancelled'] as const) {
      for (const event of events) {
        assert.equal(canTransition(status, event), false, `${status} + ${event.type}`);
        assert.throws(() => transition(order(status), event), /cannot record/);
      }
    }
  });

  it('cancels an unapproved order and refuses to cancel a shipped one', async () => {
    assert.equal(transition(order('quoted'), { type: 'cancelled', actor: 'human' }).status, 'cancelled');
    assert.equal(transition(order('awaiting_user'), { type: 'cancelled', actor: 'human' }).status, 'cancelled');
    assert.throws(() => transition(order('shipped'), { type: 'cancelled', actor: 'human' }), /cannot record/);
  });
});
