import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMoney,
  compareMoney,
  formatMoney,
  moneyFromUnits,
  parseMoney,
  PRECISION,
  subtractMoney,
  sumMoney,
} from '../src/core/money.ts';

describe('money', async () => {
  it('parses naira to kobo exactly', async () => {
    assert.deepEqual(parseMoney('5200.00', 'NGN'), { currency: 'NGN', units: 520_000 });
    assert.deepEqual(parseMoney('0.01', 'NGN'), { currency: 'NGN', units: 1 });
    assert.deepEqual(parseMoney('19.99', 'NGN'), { currency: 'NGN', units: 1_999 });
  });

  it('honours each asset precision', async () => {
    assert.deepEqual(parseMoney('12.345678', 'USDC'), { currency: 'USDC', units: 12_345_678 });
    assert.throws(() => parseMoney('12.345', 'NGN'), /at most 2 decimal places/);
    assert.throws(() => parseMoney('1.1234567', 'USDC'), /at most 6 decimal places/);
  });

  it('refuses anything that is not plain exact decimal text', async () => {
    for (const bad of ['0', '0.00', '-1', '1e3', '1,000', ' 10', '10 ', '.5', 'NaN', 'Infinity', '0x10']) {
      assert.throws(() => parseMoney(bad, 'NGN'), RangeError, bad);
    }
    assert.throws(() => parseMoney(5200 as unknown as string, 'NGN'), RangeError);
  });

  it('refuses amounts past the accepted ceiling', async () => {
    assert.throws(() => parseMoney('10000000.01', 'NGN'), /ceiling/);
    assert.equal(formatMoney(parseMoney('10000000.00', 'NGN')), '10000000.00');
  });

  it('round trips through formatting at the asset precision', async () => {
    assert.equal(formatMoney(parseMoney('0.01', 'NGN')), '0.01');
    assert.equal(formatMoney(parseMoney('1500.5', 'NGN')), '1500.50');
    assert.equal(formatMoney(parseMoney('0.000001', 'USDC')), '0.000001');
    assert.equal(PRECISION.USDC, 6);
  });

  it('adds, subtracts and compares within one currency only', async () => {
    const a = parseMoney('100.00', 'NGN');
    const b = parseMoney('25.50', 'NGN');
    assert.equal(formatMoney(addMoney(a, b)), '125.50');
    assert.equal(formatMoney(subtractMoney(a, b)), '74.50');
    assert.equal(compareMoney(a, b), 1);
    assert.equal(formatMoney(sumMoney([a, b, parseMoney('0.50', 'NGN')], 'NGN')), '126.00');
    assert.throws(() => addMoney(a, parseMoney('1', 'USDC')), /currency mismatch/);
  });

  it('never reports a negative balance', async () => {
    assert.throws(() => subtractMoney(parseMoney('1.00', 'NGN'), parseMoney('2.00', 'NGN')), /negative/);
  });

  it('refuses non-integer units', async () => {
    assert.throws(() => moneyFromUnits(1.5, 'NGN'), /positive integer/);
    assert.throws(() => moneyFromUnits(0, 'NGN'), /positive integer/);
  });
});
