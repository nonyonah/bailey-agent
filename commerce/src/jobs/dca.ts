/**
 * The DCA runner. One pass over the plans that are due, in the worker's own tick.
 *
 * A scheduled buy inside the limits runs without a prompt: that is the whole
 * point of a standing plan, and the limits — not a chat message — are what bound
 * it. Anything refused is recorded and the plan advances anyway, so a broken plan
 * cannot spin a buy every thirty seconds.
 */
import { CommerceError } from '../core/errors.ts';
import { moneyFromUnits } from '../core/money.ts';
import type { Store } from '../core/store.ts';
import type { StockCatalogue } from '../stocks/api.ts';
import { buyStock, nextRunAfter, type StockBuyResult, type StockSigner } from '../stocks/buy.ts';
import type { ChainReader } from '../stocks/chain.ts';
import type { StockDex } from '../stocks/dex.ts';
import type { StockRules } from '../stocks/limits.ts';
import { nextRunAt } from '../stocks/plans.ts';

export interface DcaDeps {
  readonly store: Store;
  readonly rules: StockRules;
  readonly catalogue: StockCatalogue;
  readonly dex: StockDex;
  readonly chain: ChainReader;
  readonly signer?: StockSigner | null;
  readonly now?: () => number;
  /** Told about each finished plan run, so a person hears about a scheduled buy. */
  readonly notify?: (notice: DcaNotice) => Promise<void> | void;
}

export interface DcaNotice {
  readonly planId: string;
  readonly userRefHash: string;
  readonly symbol: string;
  readonly spent: string;
  readonly outcome: 'bought' | 'refused' | 'failed';
  readonly reason: string;
  readonly txHash: string | null;
  readonly explorerUrl: string | null;
}

export interface DcaReport {
  readonly due: number;
  readonly bought: number;
  readonly refused: number;
  readonly failed: number;
}

export async function runDuePlans(deps: DcaDeps, limit = 10): Promise<DcaReport> {
  const now = deps.now?.() ?? Date.now();
  const report = { due: 0, bought: 0, refused: 0, failed: 0 };
  if (!deps.rules.enabled) return report;

  for (const plan of deps.store.stockPlansDue(now, limit)) {
    report.due += 1;
    const advance = () => deps.store.updateStockPlan(plan.id, { nextRunAt: nextRunAfter(plan.frequency, now) }, now);
    try {
      const token = await deps.catalogue.find(plan.symbol);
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
        deps.store.updateStockPlan(plan.id, { active: false }, now);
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

/** A plan's own next run, for the API to show without recomputing the rule. */
export { nextRunAt };
