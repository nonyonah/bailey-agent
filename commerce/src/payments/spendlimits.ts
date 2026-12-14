/**
 * What a person lets Bailey move for them when the money is ours to send.
 *
 * Card purchases are bounded and approved at the card layer — Agentcard's own
 * passkey and its cardholder caps — so they are deliberately not measured here.
 * What is measured is money our own rails pay out: a merchant's transfer
 * instruction through Paystack or Flutterwave today. The deployment ships starting
 * numbers so the first transfer is bounded, the person moves them on one page, and
 * the top of the range is a ceiling in code that no page and no request can raise.
 * A refusal names the number that was hit, in the currency the transfer is in.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney, parseMoney, type Money } from '../core/money.ts';

export type SpendLimitKey = 'per_order' | 'daily' | 'weekly';

/** What a purchase can be priced in. USDC is a rail, not a shop's currency. */
export type SpendCurrency = 'NGN' | 'USD';

export interface SpendLimitField {
  readonly key: SpendLimitKey;
  readonly label: string;
  /** One line under the slider, in the person's language. */
  readonly help: string;
  readonly floor: string;
  readonly ceiling: string;
  readonly step: string;
}

/** A person's own numbers, as exact decimal text. */
export type PersonSpendLimits = {
  readonly per_order: string;
  readonly daily: string;
  readonly weekly: string;
  /** When the person last saved them; null while they are still the defaults. */
  readonly updated_at: number | null;
};

interface CurrencyRules {
  readonly defaults: Omit<PersonSpendLimits, 'updated_at'>;
  readonly ceilings: Record<SpendLimitKey, string>;
  readonly floor: string;
  readonly step: string;
}

const RULES: Record<SpendCurrency, CurrencyRules> = {
  NGN: {
    // ₦50,000 is the local ceiling the agent tool already refuses above, so the
    // shipped default and that guard agree on the first day.
    defaults: { per_order: '50000', daily: '100000', weekly: '300000' },
    ceilings: { per_order: '200000', daily: '500000', weekly: '2000000' },
    floor: '1000',
    step: '500',
  },
  USD: {
    defaults: { per_order: '50', daily: '100', weekly: '300' },
    ceilings: { per_order: '250', daily: '500', weekly: '2000' },
    floor: '1',
    step: '5',
  },
};

const KEYS: readonly SpendLimitKey[] = ['per_order', 'daily', 'weekly'];

/** A shop's currency, or null for one no ceiling is written for. */
export function spendCurrency(currency: string): SpendCurrency | null {
  return currency === 'NGN' || currency === 'USD' ? currency : null;
}

export function defaultSpendLimits(currency: SpendCurrency): PersonSpendLimits {
  const defaults = RULES[currency].defaults;
  // Canonical decimal text, so a default reads the same as a saved number.
  return {
    per_order: formatMoney(parseMoney(defaults.per_order, currency)),
    daily: formatMoney(parseMoney(defaults.daily, currency)),
    weekly: formatMoney(parseMoney(defaults.weekly, currency)),
    updated_at: null,
  };
}

export function spendFields(currency: SpendCurrency): SpendLimitField[] {
  const rules = RULES[currency];
  const labels: Record<SpendLimitKey, { label: string; help: string }> = {
    per_order: { label: 'One transfer', help: 'The most a single transfer we pay for you may cost.' },
    daily: { label: 'A day', help: 'Everything we transfer for you in one day, added up.' },
    weekly: { label: 'A week', help: 'Everything we transfer for you in seven days, added up.' },
  };
  return KEYS.map((key) => ({
    key,
    label: labels[key].label,
    help: labels[key].help,
    floor: rules.floor,
    ceiling: rules.ceilings[key],
    step: rules.step,
  }));
}

/**
 * Read numbers a page sent. Anything outside the field's own range is refused
 * rather than clamped: a person who typed ₦900,000 should be told the most this
 * service will move, not quietly given ₦200,000.
 */
export function readSpendLimits(input: Record<string, unknown>, currency: SpendCurrency): PersonSpendLimits {
  const rules = RULES[currency];
  const read: Record<SpendLimitKey, Money> = { per_order: { currency, units: 0 }, daily: { currency, units: 0 }, weekly: { currency, units: 0 } };
  for (const key of KEYS) {
    const value = input[key];
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
    if (text === '') throw new CommerceError('invalid_input', `${key} is required`);
    let money: Money;
    try {
      money = parseMoney(text, currency);
    } catch (error) {
      throw new CommerceError('invalid_input', `${key} must be a plain ${currency} amount`, { reason: (error as Error).message });
    }
    const floor = parseMoney(rules.floor, currency);
    const ceiling = parseMoney(rules.ceilings[key], currency);
    if (money.units < floor.units) {
      throw new CommerceError('invalid_input', `${key} cannot be below ${formatMoney(floor)}`, { field: key, floor: formatMoney(floor) });
    }
    if (money.units > ceiling.units) {
      throw new CommerceError('invalid_input', `${key} cannot be above ${formatMoney(ceiling)}`, { field: key, ceiling: formatMoney(ceiling) });
    }
    read[key] = money;
  }
  if (read.daily.units < read.per_order.units) {
    throw new CommerceError('invalid_input', 'a daily limit below the per-purchase limit would refuse the first order', { field: 'daily' });
  }
  if (read.weekly.units < read.daily.units) {
    throw new CommerceError('invalid_input', 'a weekly limit below the daily limit would stop a normal day', { field: 'weekly' });
  }
  return {
    per_order: formatMoney(read.per_order),
    daily: formatMoney(read.daily),
    weekly: formatMoney(read.weekly),
    updated_at: null,
  };
}

/**
 * The one place a purchase is measured against a person's numbers. Throws
 * `spend_cap` naming the ceiling it hit, so the answer to a person says which of
 * their own numbers refused it rather than "not allowed".
 */
export function assertSpendWithin(input: {
  currency: SpendCurrency;
  amount: Money;
  limits: PersonSpendLimits;
  spentToday: Money;
  spentWeek: Money;
}): void {
  const { currency, amount, limits } = input;
  if (amount.currency !== currency) throw new CommerceError('invalid_input', 'a purchase is measured in its own currency');
  const spent: Record<SpendLimitKey, Money> = {
    per_order: { currency, units: 0 },
    daily: input.spentToday,
    weekly: input.spentWeek,
  };
  for (const key of KEYS) {
    const limit = parseMoney(limits[key], currency);
    if (amount.units + spent[key].units <= limit.units) continue;
    const price = formatMoney(amount);
    const ceiling = formatMoney(limit);
    const message = key === 'per_order'
      ? `this transfer is ${price}, above your ${ceiling} per-transfer limit`
      : `this transfer is ${price}, and with ${formatMoney(spent[key])} already sent it passes your ${ceiling} ${key === 'daily' ? 'daily' : 'weekly'} limit`;
    throw new CommerceError('spend_cap', message, {
      limit: key,
      ceiling,
      amount: price,
      spent: formatMoney(spent[key]),
      currency,
    });
  }
}

/** A stored row's units, back to the text the API speaks. */
export function limitsFromUnits(currency: SpendCurrency, row: {
  perOrder: number; daily: number; weekly: number; updatedAt: number;
}): PersonSpendLimits {
  return {
    per_order: formatMoney({ currency, units: row.perOrder }),
    daily: formatMoney({ currency, units: row.daily }),
    weekly: formatMoney({ currency, units: row.weekly }),
    updated_at: row.updatedAt,
  };
}

export function unitsOf(currency: SpendCurrency, text: string): number {
  return parseMoney(text, currency).units;
}

/** The currencies this module writes ceilings for, for a route that must name one. */
export function isSpendCurrency(value: string): value is SpendCurrency {
  return spendCurrency(value) !== null;
}

