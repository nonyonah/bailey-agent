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
      return `${plan.id} — ${formatMoney(moneyFromUnits(plan.usdcUnits, 'USD'))} of ${plan.symbol}${where} ${plan.frequency}, ${describeRule(storedRule(plan.rule))} (${state}, next ${when} UTC)`;
    })
    .join('\n');
}
