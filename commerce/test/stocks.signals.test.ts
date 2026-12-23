import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { runDuePlans } from '../src/jobs/dca.ts';
import type { StockToken } from '../src/stocks/api.ts';
import type { SwapPlan } from '../src/stocks/dex.ts';
import { stockRulesFromEnv } from '../src/stocks/limits.ts';
import { portfolioView, type Holding } from '../src/stocks/portfolio.ts';
import { tokenPriceMicros } from '../src/stocks/price.ts';
import {
  ALWAYS,
  evaluatePlan,
  parseRule,
  serializeRule,
  storedRule,
  type DipRule,
  type PlanRule,
} from '../src/stocks/signals.ts';

const DAY = 86_400_000;
const TOKEN: StockToken = { symbol: 'AAPLc', name: 'Apple Inc.', address: `0x${'b2'.repeat(20)}`, decimals: 18, iconUrl: null };

const dip = (overrides: Partial<DipRule> = {}): DipRule => ({
  kind: 'dip',
  dipPct: 3,
  windowDays: 7,
  minSamples: 24,
  ...overrides,
});

describe('plan rules', async () => {
  it('defaults to buying on the schedule when no rule is given', async () => {
    assert.deepEqual(parseRule(undefined), ALWAYS);
    assert.deepEqual(parseRule(''), ALWAYS);
    assert.deepEqual(parseRule({ kind: 'always' }), ALWAYS);
    assert.deepEqual(parseRule('always'), ALWAYS);
  });

  it('reads the dip shorthand with its defaults, and a full object with its own numbers', async () => {
    assert.deepEqual(parseRule('dip'), dip());
    assert.deepEqual(parseRule({ kind: 'dip', dip_pct: 5, window_days: 14, min_samples: 48 }), dip({ dipPct: 5, windowDays: 14, minSamples: 48 }));
    assert.deepEqual(parseRule({ kind: 'dip', dipPct: 2.5 }), dip({ dipPct: 2.5 }));
  });

  it('refuses a threshold nobody could have meant instead of buying every time', async () => {
    const refuses = (input: unknown, pattern: RegExp) =>
      assert.throws(() => parseRule(input), (error: unknown) => {
        assert.ok(error instanceof CommerceError);
        assert.equal(error.code, 'invalid_input');
        assert.match(error.message, pattern);
        return true;
      });
    refuses('sometimes', /always|dip/);
    refuses({ kind: 'dip', dip_pct: 0 }, /0\.1% to 50%/);
    refuses({ kind: 'dip', dip_pct: 80 }, /0\.1% to 50%/);
    refuses({ kind: 'dip', window_days: 90 }, /1 to 30 days/);
    refuses({ kind: 'dip', min_samples: 1 }, /at least two/);
  });

  it('round-trips through the database and falls back to the schedule on junk', async () => {
    const rule = dip({ dipPct: 4.25 });
    assert.deepEqual(storedRule(serializeRule(rule)), rule);
    assert.deepEqual(storedRule('not json'), ALWAYS);
    assert.deepEqual(storedRule('{"kind":"mystery"}'), ALWAYS);
    assert.deepEqual(storedRule(null), ALWAYS);
  });
});

describe('when a plan buys', async () => {
  it('always buys on its schedule and says so', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: ALWAYS, priceMicros: 231_000_000, averageMicros: null, samples: 0 });
    assert.equal(signal.buy, true);
    assert.match(signal.reason, /buys on its schedule/);
    assert.equal(signal.price, '231.00');
  });

  it('buys when the price is far enough under the trailing average', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 95_000_000, averageMicros: 100_000_000, samples: 40 });
    assert.equal(signal.buy, true);
    assert.equal(signal.belowPct, 5);
    assert.match(signal.reason, /5% under its 7-day average of 100\.00 USDC, past the 3%/);
  });

  it('holds back when the price is not far enough under, and says how far it is', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 99_000_000, averageMicros: 100_000_000, samples: 40 });
    assert.equal(signal.buy, false);
    assert.equal(signal.belowPct, 1);
    assert.match(signal.reason, /1% under its 7-day average of 100\.00 USDC; this plan buys at 3%/);
  });

  it('states a price above the average as above, never as a negative dip', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 102_000_000, averageMicros: 100_000_000, samples: 40 });
    assert.equal(signal.buy, false);
    assert.equal(signal.belowPct, -2);
    assert.match(signal.reason, /2% above/);
  });

  it('waits while it has seen too little of the market to judge', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 90_000_000, averageMicros: 100_000_000, samples: 6 });
    assert.equal(signal.buy, false);
    assert.match(signal.reason, /only 6 of 24 price samples in the last 7 days/);
  });

  it('waits with a plain sentence when no price history exists at all', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 90_000_000, averageMicros: null, samples: 0 });
    assert.equal(signal.buy, false);
    assert.match(signal.reason, /no price history for AAPLc yet/);
  });

  it('buys exactly on the threshold, because a rule is a line and not an approximation', async () => {
    const signal = evaluatePlan({ symbol: 'AAPLc', rule: dip(), priceMicros: 97_000_000, averageMicros: 100_000_000, samples: 40 });
    assert.equal(signal.buy, true);
    assert.equal(signal.belowPct, 3);
  });
});

describe('reading a price', async () => {
  const dex = (amountOut: bigint) => ({
    async quote(): Promise<SwapPlan> {
      return { approvalTarget: null, amountInUnits: 1_000_000n, amountOutUnits: amountOut, minimumOutUnits: amountOut, call: { to: `0x${'11'.repeat(20)}`, data: '0x', value: '0x0' }, source: 'kyberswap' as const };
    },
  });
  const signer = {
    address: async () => `0x${'22'.repeat(20)}`,
    walletFor: async () => ({ walletId: 'wallet-price-probe', address: `0x${'22'.repeat(20)}` }),
    send: async () => ({ hash: '0xdead' }),
    transfer: async () => ({ hash: '0xdead' }),
  };

  it('prices the mock network at the one-token-per-USDC it fills at', async () => {
    assert.equal(await tokenPriceMicros({ dex: dex(0n), network: 'sepolia', signer: null }, TOKEN), 1_000_000);
  });

  it('reads one dollar of mainnet route as the price of a whole token', async () => {
    // One USDC buys 0.004 tokens, so a token is 250.00 USDC.
    const price = await tokenPriceMicros({ dex: dex(4_000_000_000_000_000n), network: 'mainnet', signer }, TOKEN);
    assert.equal(price, 250_000_000);
  });

  it('refuses to price anything without a wallet, rather than guessing', async () => {
    await assert.rejects(
      () => tokenPriceMicros({ dex: dex(1n), network: 'mainnet', signer: null }, TOKEN),
      (error: unknown) => {
        assert.ok(error instanceof CommerceError);
        assert.equal(error.code, 'rail_unavailable');
        return true;
      },
    );
  });
});

describe('a portfolio', async () => {
  const holding = (overrides: Partial<Holding> = {}): Holding => ({
    symbol: 'AAPLc',
    decimals: 18,
    tokensAtomic: (2n * 10n ** 18n).toString(),
    costUnits: 200,
    ...overrides,
  });
  const week = { spentThisWeek: parseMoney('4.00', 'USD'), weeklyLimit: parseMoney('10.00', 'USD') };

  it('prices what is held against the last price seen and states the gain', async () => {
    const view = portfolioView({ holdings: [holding()], prices: new Map([['AAPLc', 1_100_000]]), ...week });
    assert.equal(view.positions[0]?.tokens, '2');
    assert.equal(view.positions[0]?.cost, '2.00');
    assert.equal(view.positions[0]?.value, '2.20');
    assert.equal(view.positions[0]?.unrealized_pnl, '0.20');
    assert.equal(view.positions[0]?.unrealized_pct, 10);
    assert.equal(view.total_value, '2.20');
    assert.equal(view.week.remaining, '6.00');
    assert.match(view.summary, /AAPLc: 2 tokens, worth 2\.20 USDC against 2\.00 spent \(\+10%\)/);
  });

  it('states a loss with its sign instead of hiding the minus', async () => {
    const view = portfolioView({ holdings: [holding()], prices: new Map([['AAPLc', 900_000]]), ...week });
    assert.equal(view.positions[0]?.unrealized_pnl, '-0.20');
    assert.equal(view.positions[0]?.unrealized_pct, -10);
    assert.match(view.summary, /-10%/);
  });

  it('leaves a position unpriced rather than inventing a value', async () => {
    const view = portfolioView({ holdings: [holding()], prices: new Map([['AAPLc', null]]), ...week });
    assert.equal(view.positions[0]?.value, null);
    assert.equal(view.total_value, null);
    assert.match(view.summary, /not everything is priced yet/);
  });

  it('says nothing is held, and still shows the week', async () => {
    const view = portfolioView({ holdings: [], prices: new Map(), ...week });
    assert.equal(view.positions.length, 0);
    assert.equal(view.total_cost, '0.00');
    assert.match(view.summary, /Nothing held yet/);
    assert.match(view.summary, /4\.00 of 10\.00 USDC used, 6\.00 left/);
  });
});

describe('a plan run', async () => {
  function store(): { store: Store; close: () => void } {
    const directory = mkdtempSync(path.join(tmpdir(), 'stocks-signals-'));
    const db = new Store(path.join(directory, 'commerce.db'));
    return { store: db, close: async () => { await db.close(); rmSync(directory, { recursive: true, force: true }); } };
  }

  const catalogue = {
    find: async (symbol: string) => ({ ...TOKEN, symbol: symbol.endsWith('c') ? symbol : `${symbol}c` }),
    tokens: async () => [TOKEN],
    chain: async () => null,
  } as unknown as Parameters<typeof runDuePlans>[0]['catalogue'];

  const deps = (db: Store, overrides: Partial<Parameters<typeof runDuePlans>[0]> = {}) => {
    let clock = 1_000 * DAY;
    return {
      store: db,
      rules: stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia' } as NodeJS.ProcessEnv),
      catalogue,
      dex: { quote: async () => { throw new Error('the mock never quotes'); } },
      chain: { allowance: async () => 0n, status: async () => 'pending' as const },
      now: () => clock,
      advance: (ms: number) => { clock += ms; },
      ...overrides,
    };
  };

  it('buys an unconditional plan and records the fill', async () => {
    const { store: db, close } = store();
    try {
      const plan = await db.createStockPlan({ userRefHash: 'h1', symbol: 'AAPLc', usdcUnits: 100, frequency: 'daily', nextRunAt: 0, now: 1_000 * DAY });
      const report = await runDuePlans(deps(db));
      assert.equal(report.bought, 1);
      assert.equal(report.skipped, 0);
      const attempts = await db.stockAttempts('h1');
      assert.equal(attempts[0]?.outcome, 'bought');
      assert.ok((await db.stockPlan(plan.id)).nextRunAt > 1_000 * DAY);
    } finally {
      close();
    }
  });

  it('skips a dip plan with its reason, spends nothing, and still advances it', async () => {
    const { store: db, close } = store();
    try {
      const rule: PlanRule = dip({ minSamples: 2 });
      const plan = await db.createStockPlan({ userRefHash: 'h2', symbol: 'AAPLc', usdcUnits: 100, frequency: 'daily', rule: serializeRule(rule), nextRunAt: 0, now: 1_000 * DAY });
      // A mock network posts one price, so the plan can never see a dip there: the
      // run must hold back rather than quietly buy anyway.
      await db.recordStockQuote('AAPLc', 1_000_000, 999 * DAY);
      await db.recordStockQuote('AAPLc', 1_000_000, 1_000 * DAY);
      const report = await runDuePlans(deps(db));
      assert.equal(report.skipped, 1);
      assert.equal(report.bought, 0);
      const attempt = (await db.stockAttempts('h2'))[0];
      assert.equal(attempt?.outcome, 'skipped');
      assert.match(attempt?.reason ?? '', /this plan buys at 3%/);
      assert.equal(await db.stockSpentSince('h2', 0), 0);
      assert.ok((await db.stockPlan(plan.id)).nextRunAt > 1_000 * DAY);
    } finally {
      close();
    }
  });

  it('keeps a price history for the symbols its active plans watch', async () => {
    const { store: db, close } = store();
    try {
      await db.createStockPlan({ userRefHash: 'h3', symbol: 'AAPLc', usdcUnits: 100, frequency: 'weekly', nextRunAt: 9_999 * DAY, now: 1_000 * DAY });
      await runDuePlans(deps(db));
      assert.equal((await db.latestStockQuote('AAPLc'))?.priceMicros, 1_000_000);
      assert.equal((await db.stockQuoteStats('AAPLc', 1_000 * DAY - 1)).count, 1);
      // A second pass inside the sampling interval does not stack samples.
      await runDuePlans(deps(db));
      assert.equal((await db.stockQuoteStats('AAPLc', 0)).count, 1);
    } finally {
      close();
    }
  });

  it('leaves a Solana plan alone while Solana is switched off', async () => {
    const { store: db, close } = store();
    try {
      const solana = await db.createStockPlan({ userRefHash: 'h5', symbol: 'AAPLX', usdcUnits: 100, frequency: 'daily', chain: 'solana', nextRunAt: 0, now: 1_000 * DAY });
      const base = await db.createStockPlan({ userRefHash: 'h5', symbol: 'AAPLc', usdcUnits: 100, frequency: 'daily', nextRunAt: 0, now: 1_000 * DAY });
      const report = await runDuePlans(deps(db, { solanaEnabled: false }));
      assert.equal(report.due, 1, 'only the Base plan is picked up');
      assert.equal(report.bought, 1);
      assert.ok((await db.stockPlan(base.id)).nextRunAt > 1_000 * DAY);
      // The Solana plan is neither run nor failed: it waits, untouched.
      assert.equal((await db.stockPlan(solana.id)).nextRunAt, 0);
      assert.equal((await db.stockAttempts('h5')).length, 1);
    } finally {
      close();
    }
  });

  it('says nothing bought when the kill switch is off', async () => {
    const { store: db, close } = store();
    try {
      await db.createStockPlan({ userRefHash: 'h4', symbol: 'AAPLc', usdcUnits: 100, frequency: 'daily', nextRunAt: 0, now: 1_000 * DAY });
      const report = await runDuePlans(deps(db, { rules: stockRulesFromEnv({ NETWORK: 'sepolia' } as NodeJS.ProcessEnv) }));
      assert.deepEqual(report, { due: 0, bought: 0, refused: 0, failed: 0, skipped: 0 });
      assert.equal((await db.stockAttempts('h4')).length, 0);
    } finally {
      close();
    }
  });
});
