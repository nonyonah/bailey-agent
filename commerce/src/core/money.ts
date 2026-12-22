/**
 * Exact money. Integer minor units in every stored value, decimal text only at
 * the edge. A float never touches an amount that can move.
 */

export const CURRENCIES = ['NGN', 'USDC', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** Minor-unit precision per asset. NGN has kobo; USDC has 6 decimals on Base. */
export const PRECISION: Record<Currency, number> = { NGN: 2, USDC: 6, USD: 2 };

/** Largest accepted amount in major units. A sanity ceiling, not a spend policy. */
export const MAX_MAJOR: Record<Currency, number> = { NGN: 10_000_000, USDC: 1_000_000, USD: 1_000_000 };

export interface Money {
  readonly currency: Currency;
  readonly units: number;
}

// Up to nine fraction digits parse here; each asset then enforces its own precision.
const DECIMAL = /^(0|[1-9]\d{0,8})(?:\.(\d{1,9}))?$/;

export function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (CURRENCIES as readonly string[]).includes(value);
}

/** Parse decimal text into exact units. Rejects anything a page or model invented. */
export function parseMoney(value: string, currency: Currency): Money {
  if (typeof value !== 'string' || !DECIMAL.test(value)) {
    throw new RangeError('amount must be plain decimal text');
  }
  const [, whole = '', fraction = ''] = DECIMAL.exec(value) ?? [];
  const precision = PRECISION[currency];
  if (fraction.length > precision) {
    throw new RangeError(`${currency} carries at most ${precision} decimal places`);
  }
  const units = Number(whole) * 10 ** precision + Number(fraction.padEnd(precision, '0'));
  if (!Number.isSafeInteger(units) || units <= 0) throw new RangeError('amount must be positive and exact');
  if (units > MAX_MAJOR[currency] * 10 ** precision) throw new RangeError('amount exceeds the accepted ceiling');
  return { currency, units };
}

/** Format units back to decimal text with the asset's own precision. */
export function formatMoney(value: Money): string {
  const precision = PRECISION[value.currency];
  const whole = Math.floor(value.units / 10 ** precision);
  const fraction = String(value.units % 10 ** precision).padStart(precision, '0');
  return precision === 0 ? String(whole) : `${whole}.${fraction}`;
}

export function moneyFromUnits(units: number, currency: Currency): Money {
  if (!Number.isSafeInteger(units) || units <= 0) throw new RangeError('units must be a positive integer');
  return { currency, units };
}

function sameCurrency(a: Money, b: Money) {
  if (a.currency !== b.currency) throw new RangeError('currency mismatch');
}

export function addMoney(a: Money, b: Money): Money {
  sameCurrency(a, b);
  const units = a.units + b.units;
  if (!Number.isSafeInteger(units)) throw new RangeError('amount overflow');
  return { currency: a.currency, units };
}

/** Subtract, refusing to go below zero: a balance is never asserted negative. */
export function subtractMoney(a: Money, b: Money): Money {
  sameCurrency(a, b);
  if (b.units > a.units) throw new RangeError('result would be negative');
  return { currency: a.currency, units: a.units - b.units };
}

export function sumMoney(values: readonly Money[], currency: Currency): Money {
  return values.reduce<Money>((total, value) => addMoney(total, value), { currency, units: 0 });
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b);
  return a.units < b.units ? -1 : a.units > b.units ? 1 : 0;
}

export function maxMoney(a: Money, b: Money): Money {
  return compareMoney(a, b) >= 0 ? a : b;
}

/** Minor units in one dollar, for the two dollar-denominated assets. */
const DOLLAR_UNITS: Record<Currency, number> = { USD: 100, USDC: 1_000_000, NGN: 0 };

/**
 * The same amount in another currency, at a stated naira-per-dollar rate.
 *
 * Caps are set in naira and a shop abroad prices in dollars, so one of the two
 * has to move for the ceiling to mean anything. USDC is a dollar stablecoin and
 * converts as one; the result is rounded to the target's own precision, so a
 * converted figure is always a real amount the target currency can state.
 */
export function convertMoney(value: Money, target: Currency, ngnPerUsd: number): Money {
  if (value.currency === target) return value;
  if (!Number.isFinite(ngnPerUsd) || ngnPerUsd <= 0) {
    throw new RangeError('a positive naira-per-dollar rate is required');
  }
  if (value.currency === 'NGN') {
    const dollars = value.units / 100 / ngnPerUsd;
    return { currency: target, units: Math.round(dollars * DOLLAR_UNITS[target]) };
  }
  const dollars = value.units / DOLLAR_UNITS[value.currency];
  if (target === 'NGN') return { currency: 'NGN', units: Math.round(dollars * ngnPerUsd * 100) };
  return { currency: target, units: Math.round(dollars * DOLLAR_UNITS[target]) };
}
