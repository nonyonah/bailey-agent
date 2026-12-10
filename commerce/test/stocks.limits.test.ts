import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney, type Money } from '../src/core/money.ts';
import {
  assertStockBuy,
  remainingThisWeek,
  stockRulesFromEnv,
  type StockRules,
} from '../src/stocks/limits.ts';

const usd = (value: string): Money => parseMoney(value, 'USD');
// parseMoney refuses zero, which is exactly right for a buy and wrong for "nothing spent yet".
const ZERO: Money = { currency: 'USD', units: 0 };

function rules(overrides: Partial<StockRules> = {}, limits: Partial<StockRules['limits']> = {}): StockRules {
  return {
    enabled: true,
    network: 'sepolia',
    hardCap: usd('5.00'),
    slippageBps: 100,
    ...overrides,
    limits: {
      perBuy: usd('2.00'),
      weekly: usd('10.00'),
      symbols: [],
      ...limits,
    },
  };
}

function refuses(input: Parameters<typeof assertStockBuy>[0], code: string, pattern: RegExp): void {
  assert.throws(
    () => assertStockBuy(input),
    (error: unknown) => {
      assert.ok(error instanceof CommerceError, 'a refusal is a CommerceError');
      assert.equal(error.code, code);
      assert.match(error.message, pattern);
      return true;
    },
  );
}

describe('stock limits', async () => {
  it('allows a buy inside every ceiling, including one exactly on it', async () => {
    assert.doesNotThrow(() => assertStockBuy({ symbol: 'AAPLC', amount: usd('1.50'), spentThisWeek: ZERO, rules: rules() }));
    assert.doesNotThrow(() => assertStockBuy({ symbol: 'AAPLC', amount: usd('2.00'), spentThisWeek: usd('8.00'), rules: rules() }));
  });

  it('refuses everything when the global switch is off', async () => {
    refuses(
      { symbol: 'AAPLC', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules({ enabled: false }) },
      'forbidden',
      /switched off/,
    );
  });

  it('refuses a symbol outside the allowlist and names what is allowed', async () => {
    refuses(
      { symbol: 'TSLAC', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules({}, { symbols: ['AAPLC', 'MSFTC'] }) },
      'forbidden',
      /AAPLC, MSFTC/,
    );
  });

  it('lets any listed stock through when no allowlist is configured', async () => {
    assert.doesNotThrow(() => assertStockBuy({ symbol: 'NVDAC', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules() }));
  });

  it('enforces the operator hard cap even when the per-buy limit is higher', async () => {
    refuses(
      { symbol: 'AAPLC', amount: usd('6.00'), spentThisWeek: ZERO, rules: rules({}, { perBuy: usd('100.00'), weekly: usd('500.00') }) },
      'spend_cap',
      /ceiling is 5\.00/,
    );
  });

  it('enforces the per-buy limit below the hard cap', async () => {
    refuses(
      { symbol: 'AAPLC', amount: usd('2.50'), spentThisWeek: ZERO, rules: rules() },
      'spend_cap',
      /at most 2\.00/,
    );
  });

  it('enforces the weekly limit and says how much is left', async () => {
    refuses(
      { symbol: 'AAPLC', amount: usd('2.00'), spentThisWeek: usd('9.00'), rules: rules() },
      'spend_cap',
      /1\.00 is left/,
    );
  });

  it('counts a week of spending against the weekly limit even when each buy is small', async () => {
    refuses(
      { symbol: 'AAPLC', amount: usd('0.50'), spentThisWeek: usd('9.75'), rules: rules() },
      'spend_cap',
      /0\.25 is left/,
    );
  });

  it('refuses anything that is not a positive USDC amount', async () => {
    refuses(
      { symbol: 'AAPLC', amount: { currency: 'NGN', units: 100 }, spentThisWeek: ZERO, rules: rules() },
      'invalid_input',
      /USDC only/,
    );
    refuses(
      { symbol: 'AAPLC', amount: { currency: 'USD', units: 0 }, spentThisWeek: ZERO, rules: rules() },
      'invalid_input',
      /positive USDC amount/,
    );
  });

  it('refuses a symbol that is not a symbol', async () => {
    refuses({ symbol: 'aapl c', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules() }, 'invalid_input', /symbol/);
    refuses({ symbol: '', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules() }, 'invalid_input', /symbol/);
  });

  it('lower-cases a symbol rather than refusing it', async () => {
    assert.doesNotThrow(() => assertStockBuy({ symbol: 'aaplc', amount: usd('1.00'), spentThisWeek: ZERO, rules: rules() }));
  });

  it('floors the remaining weekly amount at zero', async () => {
    assert.equal(remainingThisWeek(rules().limits, usd('12.00')).units, 0);
    assert.equal(remainingThisWeek(rules().limits, usd('4.00')).units, 600);
  });
});

describe('stock rules from the environment', async () => {
  it('defaults to the mock network with the switch off', async () => {
    const read = stockRulesFromEnv({} as NodeJS.ProcessEnv);
    assert.equal(read.enabled, false);
    assert.equal(read.network, 'sepolia');
    assert.equal(read.hardCap.units, 500);
    assert.equal(read.limits.perBuy.units, 200);
    assert.equal(read.limits.weekly.units, 1000);
    assert.deepEqual(read.limits.symbols, []);
  });

  it('reads the operator ceilings and de-duplicates the allowlist', async () => {
    const read = stockRulesFromEnv({
      NETWORK: 'mainnet',
      STOCKS_ENABLED: 'true',
      MAX_MAINNET_USD_PER_BUY: '5',
      STOCKS_PER_BUY_USD: '3.50',
      STOCKS_WEEKLY_USD: '20',
      STOCKS_SYMBOLS: 'aaplc, MSFTC ,aaplc',
      STOCKS_SLIPPAGE_BPS: '150',
    } as NodeJS.ProcessEnv);
    assert.equal(read.enabled, true);
    assert.equal(read.network, 'mainnet');
    assert.equal(read.limits.perBuy.units, 350);
    assert.equal(read.limits.weekly.units, 2000);
    assert.deepEqual(read.limits.symbols, ['AAPLC', 'MSFTC']);
    assert.equal(read.slippageBps, 150);
  });

  it('fails at boot on a network it does not serve', async () => {
    assert.throws(() => stockRulesFromEnv({ NETWORK: 'goerli' } as NodeJS.ProcessEnv), /sepolia or mainnet/);
  });

  it('fails at boot on a limit that is not a USD amount', async () => {
    assert.throws(() => stockRulesFromEnv({ STOCKS_PER_BUY_USD: '2.005' } as NodeJS.ProcessEnv), /STOCKS_PER_BUY_USD/);
    assert.throws(() => stockRulesFromEnv({ MAX_MAINNET_USD_PER_BUY: '0' } as NodeJS.ProcessEnv), /MAX_MAINNET_USD_PER_BUY/);
  });

  it('fails at boot on slippage outside the band', async () => {
    assert.throws(() => stockRulesFromEnv({ STOCKS_SLIPPAGE_BPS: '5' } as NodeJS.ProcessEnv), /slippage/i);
    assert.throws(() => stockRulesFromEnv({ STOCKS_SLIPPAGE_BPS: '900' } as NodeJS.ProcessEnv), /slippage/i);
  });
});
