/**
 * The Solana rail end to end, in one command:
 *
 *   COINGECKO_API_KEY=… node scripts/stocks-solana-demo.ts
 *
 * It reads the real Coingecko catalogue, resolves Apple to its Solana mint, and
 * runs the whole path against a throwaway database on the mock network: one buy
 * priced from the pool, one plan, and a scheduler pass. Nothing is signed and no
 * USDC is spent — the ids say mock and the rows go with the directory.
 *
 * No key is needed for the catalogue. One is needed for the onchain endpoints, so
 * without it the liquidity gate cannot read a pool and the script says so instead
 * of inventing a price.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { hashUserRef } from '../src/core/ids.ts';
import { parseMoney } from '../src/core/money.ts';
import type { StockCatalogue } from '../src/stocks/api.ts';
import { CoinGeckoStocks, categoriesFromEnv } from '../src/stocks/coingecko.ts';
import { Jupiter } from '../src/stocks/jupiter.ts';
import { stockRulesFromEnv } from '../src/stocks/limits.ts';
import { SolanaCluster } from '../src/stocks/solana.ts';
import { buySolanaStock, gateFromEnv } from '../src/stocks/solanabuy.ts';
import { attemptView, planView } from '../src/stocks/plans.ts';
import { portfolioView } from '../src/stocks/portfolio.ts';
import { runDuePlans } from '../src/jobs/dca.ts';

const salt = 'demo-salt-that-is-at-least-32-characters';
const rules = stockRulesFromEnv({ NETWORK: 'sepolia', STOCKS_ENABLED: 'true', STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' } as NodeJS.ProcessEnv);
const directory = mkdtempSync(path.join(tmpdir(), 'bailey-solana-'));
const store = new Store(path.join(directory, 'stocks.db'));
const stocks = new CoinGeckoStocks({ apiKey: process.env.COINGECKO_API_KEY ?? '', categories: categoriesFromEnv(process.env) });
const jupiter = new Jupiter({ apiKey: process.env.JUPITER_API_KEY ?? '' });
const cluster = new SolanaCluster({ url: process.env.SOLANA_RPC_URL });
const userRefHash = hashUserRef('guest:demo', salt);
// The Base catalogue is not used on this rail; the runner only takes it as a dependency.
const noBase = { find: async () => { throw new Error('this demo only trades on Solana'); }, tokens: async () => [] } as unknown as StockCatalogue;

try {
  const catalogue = await stocks.stocks();
  console.log(`catalogue: ${catalogue.length} tokenized stocks on Solana (from Coingecko)`);
  for (const stock of catalogue.slice(0, 5)) {
    const price = stock.priceUsd === null ? 'no price' : `$${stock.priceUsd.toFixed(2)}`;
    console.log(`  ${stock.symbol.padEnd(8)} ${stock.mint.padEnd(44)} ${price}  ${stock.name}`);
  }

  const apple = await stocks.find('AAPL');
  console.log(`\nresolved AAPL -> ${apple.symbol} (${apple.mint})`);

  const bought = await buySolanaStock(
    { store, rules, stocks, jupiter, cluster, signer: null },
    { userRefHash, stock: apple, usdcAmount: parseMoney('2.00', 'USD') },
  );
  console.log(`buy: ${bought.spent} USDC -> ${bought.received} ${bought.symbol}  id=${bought.id}  mock=${bought.mock}`);
  if (bought.pool) console.log(`  pool: $${bought.pool.reserveUsd.toFixed(0)} of depth, gate floor $${gateFromEnv().minReserveUsd}`);

  const plan = await store.createStockPlan({
    userRefHash,
    symbol: apple.symbol,
    usdcUnits: parseMoney('1.00', 'USD').units,
    frequency: 'weekly',
    chain: 'solana',
    nextRunAt: Date.now() - 1000,
  });
  console.log(`plan: ${planView(plan).id} ${planView(plan).amount} USDC ${planView(plan).frequency} on ${plan.chain} (${planView(plan).rule})`);

  const report = await runDuePlans(
    {
      store,
      rules,
      catalogue: noBase,
      dex: { quote: async () => { throw new Error('the Solana rail never uses the Base aggregator'); } },
      chain: { allowance: async () => 0n, status: async () => 'pending' },
      solana: { stocks, jupiter, cluster, signer: null, gate: gateFromEnv() },
      now: () => Date.now() + 1000,
    },
    10,
  );
  console.log(`scheduler: due=${report.due} bought=${report.bought} skipped=${report.skipped} refused=${report.refused} failed=${report.failed}`);

  console.log('\nattempts (newest first):');
  for (const attempt of await store.stockAttempts(userRefHash, 10)) {
    const view = attemptView(attempt);
    console.log(`  ${view.at} ${view.symbol} [${view.chain}] ${view.amount} USDC ${view.outcome}: ${view.reason}`);
  }

  console.log('\nportfolio:');
  const held = await store.stockPositions(userRefHash);
  const costs = new Map((await store.stockCostBySymbol(userRefHash)).map((row) => [row.symbol, row.usdcUnits]));
  const quotes = new Map<string, number | null>();
  for (const position of held) {
    // The same pool price the buy read, so the holding is marked at the market.
    const liquidity = await stocks.liquidity(apple.mint).catch(() => null);
    const live = liquidity?.priceUsd ? Math.round(liquidity.priceUsd * 1_000_000) : null;
    quotes.set(position.symbol, (await store.latestStockQuote(position.symbol))?.priceMicros ?? live);
  }
  const portfolio = portfolioView({
    holdings: held.map((position) => ({
      symbol: position.symbol,
      // The pool the buy read is the same one that prices the holding.
      decimals: 8,
      tokensAtomic: position.tokensAtomic,
      costUnits: costs.get(position.symbol) ?? 0,
    })),
    prices: quotes,
    spentThisWeek: { currency: 'USD', units: await store.stockSpentSince(userRefHash, Date.now() - 604_800_000) },
    weeklyLimit: rules.limits.weekly,
  });
  for (const line of portfolio.summary.split('\n')) console.log(`  ${line}`);

  const overPerBuy = await buySolanaStock(
    { store, rules, stocks, jupiter, cluster, signer: null },
    { userRefHash, stock: apple, usdcAmount: parseMoney('2.50', 'USD') },
  ).then(() => 'bought', (error: Error) => `refused: ${error.message}`);
  console.log(`\nabove the per-buy cap -> ${overPerBuy}`);

  const noSigner = await buySolanaStock(
    { store, rules: { ...rules, network: 'mainnet' }, stocks, jupiter, cluster, signer: null },
    { userRefHash, stock: apple, usdcAmount: parseMoney('1.00', 'USD') },
  ).then(() => 'bought', (error: Error) => `refused: ${error.message}`);
  console.log(`a live buy with no signing wallet -> ${noSigner}`);
} finally {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
}
