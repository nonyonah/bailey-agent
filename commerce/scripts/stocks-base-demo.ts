/**
 * The Base rail end to end, in one command:
 *
 *   node scripts/stocks-base-demo.ts
 *
 * It reads the real Coinbase catalogue, then runs the whole stock path against a
 * throwaway database with the mock network: one immediate buy, one plan, and a
 * scheduler pass with the clock moved forward. Nothing is signed and no USDC is
 * spent — the ids say mock and the rows are thrown away with the directory.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { hashUserRef } from '../src/core/ids.ts';
import { parseMoney } from '../src/core/money.ts';
import { StockCatalogue } from '../src/stocks/api.ts';
import { buyStock } from '../src/stocks/buy.ts';
import type { ChainReader } from '../src/stocks/chain.ts';
import type { StockDex } from '../src/stocks/dex.ts';
import { stockRulesFromEnv } from '../src/stocks/limits.ts';
import { attemptView, planView } from '../src/stocks/plans.ts';
import { portfolioView } from '../src/stocks/portfolio.ts';
import { serializeRule } from '../src/stocks/signals.ts';
import { runDuePlans } from '../src/jobs/dca.ts';

const salt = 'demo-salt-that-is-at-least-32-characters';
const rules = stockRulesFromEnv({ NETWORK: 'sepolia', STOCKS_ENABLED: 'true', STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' } as NodeJS.ProcessEnv);
const directory = mkdtempSync(path.join(tmpdir(), 'bailey-stocks-'));
const store = new Store(path.join(directory, 'stocks.db'));
const catalogue = new StockCatalogue();
// The mock network never prices or signs, so these two are deliberate stubs.
const dex: StockDex = { quote: async () => { throw new Error('the mock network never quotes a real route'); } };
const chain: ChainReader = {
  allowance: async () => 0n,
  status: async () => 'pending',
};
const userRefHash = hashUserRef('photon:+2340000000000', salt);

try {
  const tokens = await catalogue.tokens();
  console.log(`catalogue: ${tokens.length} tokenized stocks`);
  for (const token of tokens.slice(0, 5)) console.log(`  ${token.symbol.padEnd(8)} ${token.address}  ${token.decimals}dp  ${token.name}`);

  const apple = await catalogue.find('AAPL');
  console.log(`\nresolved AAPL -> ${apple.symbol} (${apple.address})`);

  const bought = await buyStock(
    { store, rules, dex, chain },
    { userRefHash, token: apple, usdcAmount: parseMoney('2.00', 'USD') },
  );
  console.log(`buy: ${bought.spent} USDC -> ${bought.received} ${bought.symbol}  id=${bought.id}  mock=${bought.mock}`);

  const plan = await store.createStockPlan({
    userRefHash,
    symbol: apple.symbol,
    usdcUnits: parseMoney('1.00', 'USD').units,
    frequency: 'weekly',
    nextRunAt: Date.now() - 1000,
  });
  console.log(`plan: ${planView(plan).id} ${planView(plan).amount} USDC ${planView(plan).frequency} (${planView(plan).rule})`);

  const report = await runDuePlans(
    { store, rules, catalogue, dex, chain, now: () => Date.now() + 1000 },
    10,
  );
  console.log(`scheduler: due=${report.due} bought=${report.bought} skipped=${report.skipped} refused=${report.refused} failed=${report.failed}`);

  // A dip plan on a network that posts one price can never be "under" it, which is
  // exactly the case worth showing: the plan holds back and says why.
  const dipPlan = await store.createStockPlan({
    userRefHash,
    symbol: apple.symbol,
    usdcUnits: parseMoney('1.00', 'USD').units,
    frequency: 'daily',
    rule: serializeRule({ kind: 'dip', dipPct: 3, windowDays: 7, minSamples: 2 }),
    nextRunAt: Date.now() - 1000,
  });
  console.log(`dip plan: ${planView(dipPlan).id} ${planView(dipPlan).amount} USDC ${planView(dipPlan).frequency} (${planView(dipPlan).rule})`);
  const dipReport = await runDuePlans(
    { store, rules, catalogue, dex, chain, now: () => Date.now() + 900_000 },
    10,
  );
  console.log(`scheduler: due=${dipReport.due} bought=${dipReport.bought} skipped=${dipReport.skipped} refused=${dipReport.refused} failed=${dipReport.failed}`);

  console.log('\nattempts (newest first):');
  for (const attempt of await store.stockAttempts(userRefHash, 10)) {
    const view = attemptView(attempt);
    console.log(`  ${view.at} ${view.symbol} ${view.amount} USDC ${view.outcome}: ${view.reason}`);
  }
  console.log('\nportfolio:');
  const held = await store.stockPositions(userRefHash);
  const costs = new Map((await store.stockCostBySymbol(userRefHash)).map((row) => [row.symbol, row.usdcUnits]));
  const quotes = new Map<string, number | null>();
  for (const position of held) quotes.set(position.symbol, (await store.latestStockQuote(position.symbol))?.priceMicros ?? null);
  const portfolio = portfolioView({
    holdings: held.map((position) => ({
      symbol: position.symbol,
      decimals: apple.decimals,
      tokensAtomic: position.tokensAtomic,
      costUnits: costs.get(position.symbol) ?? 0,
    })),
    prices: quotes,
    spentThisWeek: { currency: 'USD', units: await store.stockSpentSince(userRefHash, Date.now() - 604_800_000) },
    weeklyLimit: rules.limits.weekly,
  });
  for (const line of portfolio.summary.split('\n')) console.log(`  ${line}`);

  // Both refusals, at the sizes that actually bite: one above the per-buy cap,
  // then enough buys to reach the weekly cap.
  const overPerBuy = await buyStock(
    { store, rules, dex, chain },
    { userRefHash, token: apple, usdcAmount: parseMoney('2.50', 'USD') },
  ).then(() => 'bought', (error: Error) => `refused: ${error.message}`);
  console.log(`\nabove the per-buy cap -> ${overPerBuy}`);

  let weekly = '';
  for (let run = 0; run < 6 && !weekly; run += 1) {
    weekly = await buyStock(
      { store, rules, dex, chain },
      { userRefHash, token: apple, usdcAmount: parseMoney('2.00', 'USD') },
    ).then(() => '', (error: Error) => `refused: ${error.message}`);
  }
  console.log(`past the weekly cap -> ${weekly || 'not reached'}`);
} finally {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
}
