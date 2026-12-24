/**
 * The DCA runner. One pass over the plans that are due, in the worker's own tick.
 *
 * A scheduled buy inside the limits runs without a prompt: that is the whole
 * point of a standing plan, and the limits — not a chat message — are what bound
 * it. A plan can also carry a rule, and a rule that says "not today" is recorded
 * with its reason and the price it judged, so a person asking "why didn't it buy"
 * gets an answer instead of silence.
 *
 * Prices are sampled every tick for every symbol an active plan watches, because
 * a dip is only visible if someone was keeping a history. Anything refused or
 * skipped advances the plan anyway, so a broken plan cannot spin a buy every tick.
 */
import { CommerceError } from '../core/errors.ts';
import { moneyFromUnits } from '../core/money.ts';
import type { Store } from '../core/store.ts';
import type { StockCatalogue, StockToken } from '../stocks/api.ts';
import { buyStock, nextRunAfter, type StockBuyResult, type StockSigner } from '../stocks/buy.ts';
import type { ChainReader } from '../stocks/chain.ts';
import type { CoinGeckoStocks } from '../stocks/coingecko.ts';
import type { StockDex } from '../stocks/dex.ts';
import type { Jupiter } from '../stocks/jupiter.ts';
import type { StockRules } from '../stocks/limits.ts';
import { nextRunAt } from '../stocks/plans.ts';
import { tokenPriceMicros } from '../stocks/price.ts';
import { evaluatePlan, storedRule, type PlanRule } from '../stocks/signals.ts';
import type { SolanaReader } from '../stocks/solana.ts';
import { buySolanaStock, type LiquidityGate, type SolanaSigner } from '../stocks/solanabuy.ts';

/** Fifteen minutes between samples: dense enough for a dip, sparse enough to be free. */
export const DEFAULT_SAMPLE_INTERVAL_SECONDS = 900;
/** Quotes older than this are pruned; a 30-day rule needs a 30-day history. */
const RETENTION_DAYS = 30;

export interface DcaDeps {
  readonly store: Store;
  readonly rules: StockRules;
  readonly catalogue: StockCatalogue;
  readonly dex: StockDex;
  readonly chain: ChainReader;
  readonly signer?: StockSigner | null;
  /** The Solana rail: a plan whose chain is `solana` is filled here instead. */
  readonly solana?: SolanaDcaDeps | null;
  /** False when Solana is switched off: its plans wait instead of running or failing. */
  readonly solanaEnabled?: boolean;
  readonly now?: () => number;
  readonly sampleIntervalSeconds?: number;
  /** Told about each finished plan run, so a person hears about a scheduled buy. */
  readonly notify?: (notice: DcaNotice) => Promise<void> | void;
}

export interface SolanaDcaDeps {
  readonly stocks: CoinGeckoStocks;
  readonly jupiter: Jupiter;
  readonly cluster: SolanaReader;
  readonly signer?: SolanaSigner | null;
  readonly gate?: LiquidityGate;
}

export interface DcaNotice {
  readonly planId: string;
  readonly userRefHash: string;
  readonly symbol: string;
  readonly spent: string;
  readonly outcome: 'bought' | 'refused' | 'failed' | 'skipped';
  readonly reason: string;
  readonly txHash: string | null;
  readonly explorerUrl: string | null;
}

export interface DcaReport {
  readonly due: number;
  readonly bought: number;
  readonly refused: number;
  readonly failed: number;
  readonly skipped: number;
}

export async function runDuePlans(deps: DcaDeps, limit = 10): Promise<DcaReport> {
  const now = deps.now?.() ?? Date.now();
  const report = { due: 0, bought: 0, refused: 0, failed: 0, skipped: 0 };
  if (!deps.rules.enabled) return report;

  await trackPrices(deps, now);
  await deps.store.pruneStockQuotes(now - RETENTION_DAYS * 86_400_000);

  // With Solana switched off its plans are left alone rather than run or failed:
  // they wait, untouched, and resume if the rail is turned back on.
  for (const plan of await deps.store.stockPlansDue(now, limit, deps.solanaEnabled === false ? 'base' : undefined)) {
    report.due += 1;
    const advance = () => deps.store.updateStockPlan(plan.id, { nextRunAt: nextRunAfter(plan.frequency, now) }, now);
    const rule = storedRule(plan.rule);
    try {
      const token = plan.chain === 'solana'
        ? await solanaToken(deps, plan.symbol)
        : await deps.catalogue.find(plan.symbol);
      const signal = await judge(deps, token, rule, now, plan.chain);
      if (!signal.buy) {
        report.skipped += 1;
        await deps.store.recordStockAttempt({
          userRefHash: plan.userRefHash,
          planId: plan.id,
          symbol: token.symbol,
          usdcUnits: plan.usdcUnits,
          network: deps.rules.network,
          chain: plan.chain,
          outcome: 'skipped',
          reason: signal.reason,
          txHash: null,
          tokensAtomic: null,
          now,
        });
        await advance();
        await deps.notify?.({
          planId: plan.id,
          userRefHash: plan.userRefHash,
          symbol: token.symbol,
          spent: '0.00',
          outcome: 'skipped',
          reason: signal.reason,
          txHash: null,
          explorerUrl: null,
        });
        continue;
      }
      const usdcAmount = moneyFromUnits(plan.usdcUnits, 'USD');
      const result: StockBuyResult = plan.chain === 'solana'
        ? await buyOnSolana(deps, plan.userRefHash, plan.symbol, usdcAmount, plan.id)
        : await buyStock(deps, { userRefHash: plan.userRefHash, token, usdcAmount, planId: plan.id });
      report.bought += 1;
      await advance();
      await deps.notify?.({
        planId: plan.id,
        userRefHash: plan.userRefHash,
        symbol: result.symbol,
        spent: result.spent,
        outcome: 'bought',
        reason: result.mock
          ? (plan.chain === 'solana' ? 'mock buy on Solana' : 'mock buy on Base Sepolia')
          : `bought on ${plan.chain === 'solana' ? 'Solana' : 'Base'} through ${result.explorerUrl ?? 'the explorer'}`,
        txHash: result.txHash,
        explorerUrl: result.explorerUrl,
      });
    } catch (error) {
      const failure = error instanceof CommerceError ? error : new CommerceError('internal', 'the scheduled buy failed');
      const refused = failure.code === 'spend_cap' || failure.code === 'forbidden' || failure.code === 'invalid_input';
      report[refused ? 'refused' : 'failed'] += 1;
      // A symbol that left the catalogue would otherwise be retried forever.
      if (failure.code === 'not_found') {
        await deps.store.updateStockPlan(plan.id, { active: false }, now);
      } else {
        await advance();
      }
      await deps.notify?.({
        planId: plan.id,
        userRefHash: plan.userRefHash,
        symbol: plan.symbol,
        spent: '0.00',
        outcome: refused ? 'refused' : 'failed',
        reason: failure.message,
        txHash: null,
        explorerUrl: null,
      });
    }
  }
  return report;
}

/**
 * The price sample and the rule, in that order: a run always leaves a data point
 * behind, even when it decides not to buy.
 */
async function judge(deps: DcaDeps, token: StockToken, rule: PlanRule, now: number, chain: 'base' | 'solana' = 'base') {
  // The tick that tracks prices usually just read this one; reusing it keeps one
  // sample per interval instead of two seconds apart.
  const latest = await deps.store.latestStockQuote(token.symbol);
  const fresh = latest !== null && now - latest.at < 60_000;
  const price = fresh
    ? (latest as { priceMicros: number }).priceMicros
    : chain === 'solana' ? await solanaPriceMicros(deps, token) : await tokenPriceMicros(priceDeps(deps), token);
  if (!fresh) await deps.store.recordStockQuote(token.symbol, price, now);
  const windowDays = rule.kind === 'dip' ? rule.windowDays : 1;
  const stats = await deps.store.stockQuoteStats(token.symbol, now - windowDays * 86_400_000);
  return evaluatePlan({ symbol: token.symbol, rule, priceMicros: price, averageMicros: stats.average, samples: stats.count });
}

/** The runner already knows which network it is on; the price reader only needs that part. */
function priceDeps(deps: DcaDeps): { dex: StockDex; signer?: StockSigner | null; network: 'sepolia' | 'mainnet' } {
  return { dex: deps.dex, signer: deps.signer, network: deps.rules.network };
}

/** Keep a price history for every symbol an active plan is watching. */
async function trackPrices(deps: DcaDeps, now: number): Promise<void> {
  const interval = (deps.sampleIntervalSeconds ?? DEFAULT_SAMPLE_INTERVAL_SECONDS) * 1000;
  for (const { symbol, chain } of await deps.store.stockPlanTargets()) {
    if (chain === 'solana' && deps.solanaEnabled === false) continue;
    try {
      const latest = await deps.store.latestStockQuote(symbol);
      if (latest && now - latest.at < interval) continue;
      const token = chain === 'solana' ? await solanaToken(deps, symbol) : await deps.catalogue.find(symbol);
      const price = chain === 'solana' ? await solanaPriceMicros(deps, token) : await tokenPriceMicros(priceDeps(deps), token);
      await deps.store.recordStockQuote(token.symbol, price, now);
    } catch {
      // A price that cannot be read is not a reason to stop the scheduler; the
      // due run for this symbol records the failure on its own attempt.
    }
  }
}

/** A Solana stock as the shared shape, so a plan's rule reads it like any other token. */
async function solanaToken(deps: DcaDeps, symbol: string): Promise<StockToken> {
  if (!deps.solana) throw new CommerceError('rail_unavailable', 'Solana plans are not configured on this deployment');
  const stock = await deps.solana.stocks.find(symbol);
  return { symbol: stock.symbol, name: stock.name, address: stock.mint, decimals: 0, iconUrl: stock.iconUrl };
}

/**
 * The price a Solana plan judges, in micro USDC. The mock network has one posted
 * price; mainnet takes CoinGecko's pool price, the same number the buy's gate
 * reads, so the rule and the fill never disagree about what the stock costs.
 */
async function solanaPriceMicros(deps: DcaDeps, token: StockToken): Promise<number> {
  if (!deps.solana) throw new CommerceError('rail_unavailable', 'Solana plans are not configured on this deployment');
  const liquidity = await deps.solana.stocks.liquidity(token.address).catch(() => null);
  // Even on the mock network the pool price is real data, so a dip rule judges the
  // actual market rather than the one-dollar fiction the Base mock needs.
  if (liquidity?.priceUsd && liquidity.priceUsd > 0) return Math.round(liquidity.priceUsd * 1_000_000);
  if (deps.rules.network === 'sepolia') return 1_000_000;
  throw new CommerceError('store_unavailable', `CoinGecko has no pool price for ${token.symbol} right now`);
}

/** One scheduled Solana buy, in the same result shape the Base path returns. */
async function buyOnSolana(
  deps: DcaDeps,
  userRefHash: string,
  symbol: string,
  usdcAmount: ReturnType<typeof moneyFromUnits>,
  planId: string,
): Promise<StockBuyResult> {
  const solana = deps.solana;
  if (!solana) throw new CommerceError('rail_unavailable', 'Solana plans are not configured on this deployment');
  const stock = await solana.stocks.find(symbol);
  const result = await buySolanaStock(
    { store: deps.store, rules: deps.rules, stocks: solana.stocks, jupiter: solana.jupiter, cluster: solana.cluster, signer: solana.signer, gate: solana.gate },
    { userRefHash, stock, usdcAmount, planId },
  );
  return {
    id: result.id,
    symbol: result.symbol,
    network: result.network,
    chain: 'base',
    spent: result.spent,
    received: result.received,
    txHash: result.signature,
    explorerUrl: result.explorerUrl,
    mock: result.mock,
  };
}

/** A plan's own next run, for the API to show without recomputing the rule. */
export { nextRunAt };
