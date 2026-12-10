/**
 * When a plan should buy. A schedule alone is a cron job: these rules let a plan
 * carry a strategy — "only when the token is under its own trailing average" —
 * and, just as important, say in plain words why it held back.
 *
 * Pure on purpose. The runner supplies the price it saw and the average of what
 * it has already recorded, so every branch here is unit-tested without a clock,
 * a database or a chain.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney } from '../core/money.ts';
import type { Currency } from '../core/money.ts';

/** Prices are integer micro USDC per whole token, matching USDC's six decimals. */
export const PRICE_SCALE = 1_000_000;

export const DEFAULT_DIP_PCT = 3;
export const DEFAULT_WINDOW_DAYS = 7;
/** With the default 15-minute tracking interval this is about six hours of history. */
export const DEFAULT_MIN_SAMPLES = 24;
export const MAX_WINDOW_DAYS = 30;

export interface AlwaysRule {
  readonly kind: 'always';
}

export interface DipRule {
  readonly kind: 'dip';
  /** How far under the trailing average the price must be, in percent. */
  readonly dipPct: number;
  readonly windowDays: number;
  /** Samples needed before the rule is allowed to judge, so a fresh plan cannot guess. */
  readonly minSamples: number;
}

export type PlanRule = AlwaysRule | DipRule;

export const ALWAYS: AlwaysRule = { kind: 'always' };

function finite(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return null;
  return number;
}

/**
 * Read a rule a person or a model wrote. Accepts the object shape the API takes
 * and the shorthand a chat command produces, and refuses a threshold nobody could
 * have meant rather than quietly buying every time.
 */
export function parseRule(input: unknown): PlanRule {
  if (input === undefined || input === null || input === '') return ALWAYS;
  if (typeof input === 'string') {
    const text = input.trim().toLowerCase();
    if (text === 'always' || text === 'schedule') return ALWAYS;
    if (text === 'dip') return { kind: 'dip', dipPct: DEFAULT_DIP_PCT, windowDays: DEFAULT_WINDOW_DAYS, minSamples: DEFAULT_MIN_SAMPLES };
    throw new CommerceError('invalid_input', 'a plan rule is "always" or "dip"');
  }
  if (typeof input === 'object') {
    const shape = input as { kind?: unknown; dip_pct?: unknown; dipPct?: unknown; window_days?: unknown; windowDays?: unknown; min_samples?: unknown; minSamples?: unknown };
    const kind = String(shape.kind ?? 'always').trim().toLowerCase();
    if (kind === 'always') return ALWAYS;
    if (kind === 'dip') {
      const dipPct = finite(shape.dip_pct ?? shape.dipPct ?? DEFAULT_DIP_PCT);
      const windowDays = finite(shape.window_days ?? shape.windowDays ?? DEFAULT_WINDOW_DAYS);
      const minSamples = finite(shape.min_samples ?? shape.minSamples ?? DEFAULT_MIN_SAMPLES);
      if (dipPct === null || dipPct <= 0 || dipPct > 50) {
        throw new CommerceError('invalid_input', 'a dip rule buys below the trailing average by 0.1% to 50%');
      }
      if (windowDays === null || windowDays < 1 || windowDays > MAX_WINDOW_DAYS) {
        throw new CommerceError('invalid_input', `a dip rule looks back 1 to ${MAX_WINDOW_DAYS} days`);
      }
      if (minSamples === null || minSamples < 2 || minSamples > 10_000) {
        throw new CommerceError('invalid_input', 'a dip rule needs at least two price samples before it judges');
      }
      return {
        kind: 'dip',
        dipPct: Math.round(dipPct * 100) / 100,
        windowDays: Math.round(windowDays),
        minSamples: Math.round(minSamples),
      };
    }
    throw new CommerceError('invalid_input', 'a plan rule is "always" or "dip"');
  }
  throw new CommerceError('invalid_input', 'a plan rule is "always" or "dip"');
}

/** A rule read back from the database. An unreadable one falls back to the schedule. */
export function storedRule(text: string | null | undefined): PlanRule {
  if (!text) return ALWAYS;
  try {
    return parseRule(JSON.parse(text));
  } catch {
    return ALWAYS;
  }
}

export function serializeRule(rule: PlanRule): string {
  return JSON.stringify(rule);
}

/** Micro USDC to the two decimals a stock answer uses. */
export function formatPrice(micros: number | null): string | null {
  if (micros === null || !Number.isFinite(micros)) return null;
  const units = Math.round(micros / 10_000);
  if (units <= 0) return null;
  const money = { currency: 'USD' as Currency, units };
  return formatMoney(money);
}

/** For the one-line rule a plan is described with. */
export function describeRule(rule: PlanRule): string {
  if (rule.kind === 'always') return 'every run';
  return `only ${rule.dipPct}% under its ${rule.windowDays}-day average`;
}

export interface PlanSignal {
  readonly buy: boolean;
  readonly reason: string;
  readonly price: string | null;
  readonly average: string | null;
  /** How far under (negative is above) the trailing average, to one decimal. */
  readonly belowPct: number | null;
}

/**
 * The decision, with the sentence that explains it. `samples` is how many price
 * observations the window actually holds, so a rule that has not seen enough
 * market yet says so instead of buying on a guess.
 */
export function evaluatePlan(input: {
  readonly symbol: string;
  readonly rule: PlanRule;
  readonly priceMicros: number;
  readonly averageMicros: number | null;
  readonly samples: number;
}): PlanSignal {
  const price = formatPrice(input.priceMicros);
  if (input.rule.kind === 'always') {
    return { buy: true, reason: 'the plan buys on its schedule', price, average: null, belowPct: null };
  }
  const rule = input.rule;
  if (input.averageMicros === null || !Number.isFinite(input.averageMicros) || input.averageMicros <= 0) {
    return {
      buy: false,
      reason: `no price history for ${input.symbol} yet; the plan waits before it judges a dip`,
      price,
      average: null,
      belowPct: null,
    };
  }
  if (input.samples < rule.minSamples) {
    return {
      buy: false,
      reason: `only ${input.samples} of ${rule.minSamples} price samples in the last ${rule.windowDays} days; the plan waits before it judges a dip`,
      price,
      average: formatPrice(input.averageMicros),
      belowPct: null,
    };
  }
  const below = ((input.averageMicros - input.priceMicros) / input.averageMicros) * 100;
  const belowPct = Math.round(below * 10) / 10;
  const average = formatPrice(input.averageMicros);
  const relation = below > 0 ? `${belowPct}% under` : below === 0 ? 'at' : `${Math.abs(belowPct)}% above`;
  if (below >= rule.dipPct) {
    return {
      buy: true,
      reason: `${input.symbol} is ${relation} its ${rule.windowDays}-day average of ${average} USDC, past the ${rule.dipPct}% this plan waits for`,
      price,
      average,
      belowPct,
    };
  }
  return {
    buy: false,
    reason: `${input.symbol} is ${relation} its ${rule.windowDays}-day average of ${average} USDC; this plan buys at ${rule.dipPct}%`,
    price,
    average,
    belowPct,
  };
}
