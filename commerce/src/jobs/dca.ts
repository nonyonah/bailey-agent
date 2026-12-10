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
import type { StockDex } from '../stocks/dex.ts';
import type { StockRules } from '../stocks/limits.ts';
import { nextRunAt } from '../stocks/plans.ts';
import { tokenPriceMicros } from '../stocks/price.ts';
import { evaluatePlan, storedRule, type PlanRule } from '../stocks/signals.ts';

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
  readonly now?: () => number;
  readonly sampleIntervalSeconds?: number;
  /** Told about each finished plan run, so a person hears about a scheduled buy. */
  readonly notify?: (notice: DcaNotice) => Promise<void> | void;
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

  for (const plan of await deps.store.stockPlansDue(now, limit)) {
    report.due += 1;
    const advance = () => deps.store.updateStockPlan(plan.id, { nextRunAt: nextRunAfter(plan.frequency, now) }, now);
    const rule = storedRule(plan.rule);
    try {
      const token = await deps.catalogue.find(plan.symbol);
      const signal = await judge(deps, token, rule, now);
      if (!signal.buy) {
        report.skipped += 1;
        await deps.store.recordStockAttempt({
          userRefHash: plan.userRefHash,
          planId: plan.id,
          symbol: token.symbol,
          usdcUnits: plan.usdcUnits,
          network: deps.rules.network,
          outcome: 'skipped',
          reason: signal.reason,
          txHash: null,
          tokensAtomic: null,
          now,
        });
        advance();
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
      const result: StockBuyResult = await buyStock(deps, {
        userRefHash: plan.userRefHash,
        token,
        usdcAmount: moneyFromUnits(plan.usdcUnits, 'USD'),
        planId: plan.id,
      });
      report.bought += 1;
      advance();
      await deps.notify?.({
        planId: plan.id,
        userRefHash: plan.userRefHash,
        symbol: result.symbol,
        spent: result.spent,
        outcome: 'bought',
        reason: result.mock ? 'mock buy on Base Sepolia' : `bought on Base through ${result.explorerUrl ?? 'the explorer'}`,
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
        advance();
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
async function judge(deps: DcaDeps, token: StockToken, rule: PlanRule, now: number) {
  // The tick that tracks prices usually just read this one; reusing it keeps one
  // sample per interval instead of two seconds apart.
  const latest = await deps.store.latestStockQuote(token.symbol);
  const fresh = latest !== null && now - latest.at < 60_000;
  const price = fresh ? (latest as { priceMicros: number }).priceMicros : await tokenPriceMicros(priceDeps(deps), token);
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
  for (const symbol of await deps.store.stockPlanSymbols()) {
    try {
      const latest = await deps.store.latestStockQuote(symbol);
      if (latest && now - latest.at < interval) continue;
      const token = await deps.catalogue.find(symbol);
      await deps.store.recordStockQuote(token.symbol, await tokenPriceMicros(priceDeps(deps), token), now);
    } catch {
      // A price that cannot be read is not a reason to stop the scheduler; the
      // due run for this symbol records the failure on its own attempt.
    }
  }
}

/** A plan's own next run, for the API to show without recomputing the rule. */
export { nextRunAt };
