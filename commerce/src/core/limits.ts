/**
 * Spend caps. Four ceilings, checked in one database transaction with the
 * reservation they protect, so two concurrent orders cannot both pass on the
 * last naira. The same limits are also set on the wallet provider as a backstop;
 * this is the app-level half, and a bug here must not be the only thing stopping
 * an overspend.
 */
import type { Money } from './money.ts';
import { compareMoney } from './money.ts';
import { CommerceError } from './errors.ts';

export interface Caps {
  /** Largest single order. */
  readonly perOrder: Money;
  readonly daily: Money;
  readonly weekly: Money;
  readonly monthly: Money;
}

/** Ceilings must be ordered, so a "daily" cap can never exceed the monthly one. */
export function assertCaps(caps: Caps): void {
  const { perOrder, daily, weekly, monthly } = caps;
  for (const [name, value] of Object.entries({ perOrder, daily, weekly, monthly })) {
    if (!Number.isSafeInteger(value.units) || value.units <= 0) {
      throw new CommerceError('invalid_input', `${name} cap must be a positive integer amount`);
    }
  }
  if (compareMoney(perOrder, daily) > 0) throw new CommerceError('invalid_input', 'per-order cap cannot exceed the daily cap');
  if (compareMoney(daily, weekly) > 0) throw new CommerceError('invalid_input', 'daily cap cannot exceed the weekly cap');
  if (compareMoney(weekly, monthly) > 0) throw new CommerceError('invalid_input', 'weekly cap cannot exceed the monthly cap');
}

/** The rolling windows, largest first, so a refusal names the tightest ceiling it broke. */
export const WINDOWS = [
  { name: 'daily', seconds: 86_400 },
  { name: 'weekly', seconds: 604_800 },
  { name: 'monthly', seconds: 2_592_000 },
] as const;

export type WindowName = (typeof WINDOWS)[number]['name'];

/**
 * The naira-per-dollar rate caps are checked at.
 *
 * The same rate the card limit uses, so a dollar order is bounded by the same
 * ceiling whether it is checked here or at the vault.
 */
export function ngnPerUsd(env: NodeJS.ProcessEnv = process.env): number {
  const rate = Number(env.COMMERCE_NGN_PER_USD ?? 1_600);
  return Number.isFinite(rate) && rate > 0 ? rate : 1_600;
}

/** A ceiling a request would break, with the figures that broke it. */
export interface Breach {
  readonly window: WindowName;
  readonly cap: Money;
  /** Held by earlier orders in this window, in the cap currency. */
  readonly already: number;
  /** What this order would add, in the cap currency. */
  readonly requested: Money;
}

/** Which ceiling a request would break, or null when it fits. */
export function breachOf(
  used: readonly { window: WindowName; units: number }[],
  requested: Money,
  caps: Caps,
): Breach | null {
  for (const { name } of WINDOWS) {
    const cap = caps[name];
    if (cap.currency !== requested.currency) throw new CommerceError('invalid_input', 'cap currency does not match the order');
    const already = used.find((entry) => entry.window === name)?.units ?? 0;
    if (already + requested.units > cap.units) return { window: name, cap, already, requested };
  }
  return null;
}

/** Which ceiling a request would break, or null when it fits. */
export function breached(used: readonly { window: WindowName; units: number }[], requested: Money, caps: Caps): WindowName | null {
  return breachOf(used, requested, caps)?.window ?? null;
}
