/**
 * What a person lets Bailey spend, before any shop is involved.
 *
 * The rules matter more than the plumbing: a purchase is measured against three
 * numbers the person set, the refusal quotes the one that was hit, and the top of
 * the range is a code ceiling nothing can raise.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSpendWithin, defaultSpendLimits, limitsFromUnits, readSpendLimits, spendCurrency, spendFields, unitsOf,
} from '../src/payments/spendlimits.ts';
import { parseMoney } from '../src/core/money.ts';

const money = (text: string, currency: 'NGN' | 'USD' = 'NGN') => parseMoney(text, currency);
/** parseMoney refuses zero, and an untouched window is exactly zero. */
const nothing = (currency: 'NGN' | 'USD' = 'NGN'): { currency: 'NGN' | 'USD'; units: number } => ({ currency, units: 0 });

describe('spend limits', () => {
  it('ships a starting ceiling for each currency a shop prices in', () => {
    assert.equal(defaultSpendLimits('NGN').per_order, '50000.00');
    assert.equal(defaultSpendLimits('NGN').daily, '100000.00');
    assert.equal(defaultSpendLimits('USD').per_order, '50.00');
    assert.equal(defaultSpendLimits('NGN').updated_at, null);
    assert.equal(spendCurrency('NGN'), 'NGN');
    assert.equal(spendCurrency('USDC'), null, 'a stablecoin is a rail, not a shop currency');
    assert.deepEqual(spendFields('NGN').map((field) => field.key), ['per_order', 'daily', 'weekly']);
  });

  it('refuses numbers past the deployment ceiling instead of clamping them', () => {
    assert.throws(
      () => readSpendLimits({ per_order: '900000', daily: '900000', weekly: '900000' }, 'NGN'),
      (error: Error & { code?: string; message: string }) => error.code === 'invalid_input' && /cannot be above 200000\.00/.test(error.message),
    );
    assert.throws(
      () => readSpendLimits({ per_order: '10', daily: '100', weekly: '200' }, 'NGN'),
      (error: Error & { code?: string }) => error.code === 'invalid_input',
    );
  });

  it('refuses a daily limit that would refuse the first covered order', () => {
    assert.throws(
      () => readSpendLimits({ per_order: '20000', daily: '10000', weekly: '30000' }, 'NGN'),
      (error: Error & { message: string }) => /daily limit below the per-purchase limit/.test(error.message),
    );
    assert.throws(
      () => readSpendLimits({ per_order: '10000', daily: '20000', weekly: '15000' }, 'NGN'),
      (error: Error & { message: string }) => /weekly limit below the daily limit/.test(error.message),
    );
  });

  it('keeps what a person saved in their own words', () => {
    const saved = readSpendLimits({ per_order: '15000', daily: '20000', weekly: '40000' }, 'NGN');
    assert.deepEqual(saved, { per_order: '15000.00', daily: '20000.00', weekly: '40000.00', updated_at: null });
    assert.equal(unitsOf('NGN', saved.per_order), 1_500_000, 'kobo');
    assert.deepEqual(limitsFromUnits('NGN', { perOrder: 1_500_000, daily: 2_000_000, weekly: 4_000_000, updatedAt: 7 }).per_order, '15000.00');
  });

  it('names the ceiling a transfer passed, in the money it was priced in', () => {
    const limits = readSpendLimits({ per_order: '15000', daily: '30000', weekly: '60000' }, 'NGN');
    assert.throws(
      () => assertSpendWithin({
        currency: 'NGN', amount: money('16699.00'), limits,
        spentToday: nothing(), spentWeek: nothing(),
      }),
      (error: Error & { code?: string; details?: Record<string, unknown>; message: string }) => {
        assert.equal(error.code, 'spend_cap');
        assert.match(error.message, /^this transfer is 16699\.00, above your 15000\.00 per-transfer limit$/);
        assert.equal(error.details?.limit, 'per_order');
        return true;
      },
    );
  });

  it('counts today and the week, so the second transfer of the day is measured fairly', () => {
    const limits = readSpendLimits({ per_order: '20000', daily: '20000', weekly: '50000' }, 'NGN');
    assert.doesNotThrow(() => assertSpendWithin({
      currency: 'NGN', amount: money('12200.00'), limits,
      spentToday: nothing(), spentWeek: nothing(),
    }));
    assert.throws(
      () => assertSpendWithin({
        currency: 'NGN', amount: money('12200.00'), limits,
        spentToday: money('12200.00'), spentWeek: money('12200.00'),
      }),
      (error: Error & { code?: string; details?: Record<string, unknown>; message: string }) => {
        assert.equal(error.code, 'spend_cap');
        assert.equal(error.details?.limit, 'daily');
        assert.match(error.message, /daily limit/);
        return true;
      },
    );
    assert.throws(
      () => assertSpendWithin({
        currency: 'NGN', amount: money('12200.00'), limits,
        spentToday: nothing(), spentWeek: money('48000.00'),
      }),
      (error: Error & { code?: string; details?: Record<string, unknown> }) => error.details?.limit === 'weekly',
    );
  });

  it('measures dollars in dollars', () => {
    const limits = defaultSpendLimits('USD');
    assert.throws(
      () => assertSpendWithin({
        currency: 'USD', amount: money('60.00', 'USD'), limits,
        spentToday: nothing('USD'), spentWeek: nothing('USD'),
      }),
      (error: Error & { details?: Record<string, unknown> }) => error.details?.ceiling === '50.00',
    );
  });
});
