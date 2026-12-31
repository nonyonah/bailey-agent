/**
 * What a plan looks like from outside the database, and the two rules every
 * caller needs: how to read a frequency and when a plan runs next.
 *
 * Kept apart from the store so the chat tool, the HTTP API and the MCP server all
 * describe a plan the same way instead of each inventing a shape.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney, moneyFromUnits } from '../core/money.ts';
import type { StockAttempt, StockPlan } from '../core/store.ts';
import { FREQUENCIES, type Frequency } from './limits.ts';
import { describeRule, storedRule, type PlanRule } from './signals.ts';

export function parseFrequency(value: unknown): Frequency {
  const frequency = String(value ?? '').trim().toLowerCase();
  if (frequency === 'daily' || frequency === 'weekly') return frequency;
  throw new CommerceError('invalid_input', 'a plan repeats daily or weekly');
}

/** The next run, counted from now, never from a stale scheduled time. */
export function nextRunAt(frequency: Frequency, from: number): number {
  return from + FREQUENCIES[frequency] * 1000;
}

export interface PlanView {
  readonly id: string;
  readonly symbol: string;
  readonly chain: 'base' | 'solana';
  readonly amount: string;
  readonly frequency: Frequency;
  /** "every run" or "only 3% under its 7-day average". */
  readonly rule: string;
  readonly rule_detail: PlanRule;
  readonly active: boolean;
  readonly next_run_at: string;
  readonly created_at: string;
  /** What the person authorizes, and the provider fee shown separately from that debit. */
  readonly debit_preview: DebitPreview;
}

/** Bitpont's provider fee, shown beside the debit. It is not added to what the person authorizes. */
export const PROVIDER_FEE_BPS = 40;
export const PROVIDER_FEE_INSTALLMENTS = 52;

export interface DebitPreview {
  /** The amount the person authorizes. The fee is not included. */
  readonly debit: string;
  readonly provider_fee_bps: number;
  readonly provider_fee: string;
  readonly provider_fee_over_installments: string;
  readonly installments: number;
}

/** The full debit, and the provider fee beside it. 2.00 USDC at 40 bps is 0.008, and 52 of those is 0.416. */
export function installmentFeePreview(usdcUnits: number): DebitPreview {
  const major = usdcUnits / 100;
  const fee = (major * PROVIDER_FEE_BPS) / 10_000;
  const over = fee * PROVIDER_FEE_INSTALLMENTS;
  const shown = (value: number) => value.toFixed(3);
  return {
    debit: formatMoney(moneyFromUnits(usdcUnits, 'USD')),
    provider_fee_bps: PROVIDER_FEE_BPS,
    provider_fee: shown(fee),
    provider_fee_over_installments: shown(over),
    installments: PROVIDER_FEE_INSTALLMENTS,
  };
}

export function planView(plan: StockPlan): PlanView {
  const rule = storedRule(plan.rule);
  return {
    id: plan.id,
    symbol: plan.symbol,
    chain: plan.chain,
    amount: formatMoney(moneyFromUnits(plan.usdcUnits, 'USD')),
    frequency: plan.frequency,
    rule: describeRule(rule),
    rule_detail: rule,
    active: plan.active,
    next_run_at: new Date(plan.nextRunAt).toISOString(),
    created_at: new Date(plan.createdAt).toISOString(),
    debit_preview: installmentFeePreview(plan.usdcUnits),
  };
}

export interface AttemptView {
  readonly id: string;
  readonly symbol: string;
  readonly amount: string;
  readonly outcome: StockAttempt['outcome'];
  readonly reason: string;
  readonly network: StockAttempt['network'];
  readonly chain: StockAttempt['chain'];
  readonly tx_hash: string | null;
  readonly at: string;
}

export function attemptView(attempt: StockAttempt): AttemptView {
  return {
    id: attempt.id,
    symbol: attempt.symbol,
    amount: formatMoney(moneyFromUnits(attempt.usdcUnits, 'USD')),
    outcome: attempt.outcome,
    reason: attempt.reason,
    network: attempt.network,
    chain: attempt.chain,
    tx_hash: attempt.txHash,
    at: new Date(attempt.at).toISOString(),
  };
}

/** One line per plan, for a chat answer that must not become a table. */
export function describePlans(plans: readonly StockPlan[]): string {
  if (plans.length === 0) return 'No stock plans yet.';
  return plans
    .map((plan) => {
      const state = plan.active ? 'on' : 'paused';
      const when = new Date(plan.nextRunAt).toISOString().slice(0, 16).replace('T', ' ');
      const where = plan.chain === 'solana' ? ' on Solana' : '';
      const fee = installmentFeePreview(plan.usdcUnits);
      return `${plan.id} — ${fee.debit} USDC of ${plan.symbol}${where} ${plan.frequency}, ${describeRule(storedRule(plan.rule))} (${state}, next ${when} UTC). Provider fee ${fee.provider_fee} USDC (${fee.provider_fee_bps} bps), ${fee.provider_fee_over_installments} USDC over ${fee.installments} buys, not added to the ${fee.debit} debit.`;
    })
    .join('\n');
}
