/**
 * The limits a person sets for themselves.
 *
 * The deployment ships default numbers so a first run has bounds, but they are
 * starting points, not policy: once someone opens their limits page and moves a
 * slider, their own numbers are what the API enforces. The one thing they cannot
 * raise past is the top of the slider, which is the most this deployment will
 * move — that ceiling lives in code so no page can talk its way around it.
 */
import { CommerceError } from '../core/errors.ts';
import type { Caps } from '../core/limits.ts';
import { compareMoney, formatMoney, parseMoney, type Currency } from '../core/money.ts';
import type { StockRules } from './limits.ts';
import { SEND_CAP, parseUnits, unitString, type SendCaps } from './walletops.ts';

/** The money a person reads their limits in. The limits themselves keep the unit they are enforced in. */
export type DisplayCurrency = 'NGN' | 'USD';

export interface PersonLimitField {
  readonly key: 'buy_per_usd' | 'buy_weekly_usd' | 'send_usdc' | 'shop_per_order' | 'send_eth' | 'send_sol';
  /** What a slider calls it. */
  readonly label: string;
  /** One line under the slider, in the person's language. */
  readonly help: string;
  readonly floor: string;
  readonly ceiling: string;
  readonly step: string;
  readonly unit: string;
  readonly usd: boolean;
}

/** What one person's limits are, as exact decimal text, in the unit each is enforced in. */
export type PersonLimits = { readonly [K in PersonLimitField['key']]: string } & {
  /** The currency the person reads every limit in; the numbers above stay in their own units. */
  readonly currency: DisplayCurrency;
  /** When the person last saved them; null while they are still the defaults. */
  readonly updated_at: number | null;
};

/** The limits as a person reads them: every number in one currency, at the day's rate. */
export interface LimitsView {
  readonly currency: DisplayCurrency;
  /** Naira per dollar the numbers were converted at. */
  readonly fx_rate: number;
  readonly limits: PersonLimits;
  readonly fields: PersonLimitField[];
}

/**
 * The most this deployment will move, per field. A slider cannot go past it, and
 * a request that names a larger number is refused.
 */
export const LIMIT_CEILINGS = {
  buy_per_usd: '250',
  buy_weekly_usd: '500',
  send_usdc: '250',
  shop_per_order: '1000000',
  send_eth: '0.25',
  send_sol: '2',
} as const;

export const LIMIT_FLOORS = {
  buy_per_usd: '0.5',
  buy_weekly_usd: '1',
  send_usdc: '1',
  shop_per_order: '1000',
  send_eth: '0.001',
  send_sol: '0.01',
} as const;

export const LIMIT_STEPS = {
  buy_per_usd: '0.5',
  buy_weekly_usd: '1',
  send_usdc: '1',
  shop_per_order: '500',
  send_eth: '0.001',
  send_sol: '0.01',
} as const;

const ORDER: ReadonlyArray<{
  key: PersonLimitField['key'];
  label: string;
  help: string;
  unit: string;
  usd: boolean;
}> = [
  { key: 'buy_per_usd', label: 'One stock buy', help: 'The most a single buy of tokenized stock may spend.', unit: 'USDC', usd: true },
  { key: 'buy_weekly_usd', label: 'Each week', help: 'Everything stock buying may spend in a rolling seven days.', unit: 'USDC', usd: true },
  { key: 'send_usdc', label: 'One USDC transfer', help: 'The most one transfer may move in USDC, on Base — shown in your currency at today’s rate.', unit: 'USDC', usd: true },
  { key: 'shop_per_order', label: 'One shopping order', help: 'The most a single shopping order may cost — kept in naira, shown in your currency at today’s rate.', unit: 'NGN', usd: false },
];

/**
 * The wallet holds stablecoins, so ETH and SOL are no longer offers: their caps
 * are carried from what a person already had (or the shipped default) rather than
 * set on a page, which is why they are not in `limitFields`.
 */

/**
 * The ceilings this deployment actually offers. A per-buy slider stops at the
 * operator's own ceiling when that is lower, so a person is never offered a
 * number the API would then refuse.
 */
export function limitFields(
  rules: Pick<StockRules, 'hardCap'>,
  caps: Pick<Caps, 'perOrder' | 'daily'>,
): PersonLimitField[] {
  const hardCap = formatMoney(rules.hardCap);
  const buyCeiling = Number(hardCap) < Number(LIMIT_CEILINGS.buy_per_usd) ? hardCap : LIMIT_CEILINGS.buy_per_usd;
  const buyCeilingNumber = Number(buyCeiling);
  // A weekly slider that spans fifty buys would put every sensible number in its
  // first few pixels, so it tops out at ten buys — never below fifty USDC, never
  // above the absolute ceiling.
  const weeklyCeiling = String(
    Math.min(Number(LIMIT_CEILINGS.buy_weekly_usd), Math.max(50, buyCeilingNumber * 10, Math.ceil(buyCeilingNumber))),
  );
  // One order can never be allowed more than the deployment lets a person spend
  // in a day, so the shopping slider stops at the daily cap when that is lower.
  const shopCeiling = formatMoney({
    currency: caps.daily.currency,
    units: Math.min(parseMoney(LIMIT_CEILINGS.shop_per_order, caps.daily.currency).units, caps.daily.units),
  });
  return ORDER.map((field) => ({
    ...field,
    floor: LIMIT_FLOORS[field.key],
    ceiling:
      field.key === 'buy_per_usd'
        ? buyCeiling
        : field.key === 'buy_weekly_usd'
          ? weeklyCeiling
          : field.key === 'shop_per_order'
            ? shopCeiling
            : LIMIT_CEILINGS[field.key],
    step: LIMIT_STEPS[field.key],
  }));
}

const PLAIN = /^(0|[1-9]\d{0,8})(?:\.(\d{1,9}))?$/;

/** The unit a limit is enforced in: dollars for the wallet and stock limits, naira for shopping. */
function nativeCurrency(field: PersonLimitField): DisplayCurrency {
  return field.usd ? 'USD' : 'NGN';
}

/** A field's number as the text the API stores: two decimals for money. */
function formatField(field: PersonLimitField, text: string): string {
  if (field.usd) return formatMoney(parseMoney(text, 'USD'));
  if (field.unit === 'NGN') return formatMoney(parseMoney(text, 'NGN'));
  return text;
}

/** One amount from one currency to the other, at the day's rate; both carry two decimals. */
function convertAmount(text: string, from: DisplayCurrency, to: DisplayCurrency, rate: number): string {
  if (from === to) return formatMoney(parseMoney(text, from));
  const value = parseMoney(text, from);
  if (to === 'NGN') return formatMoney({ currency: 'NGN', units: Math.round(value.units * rate) });
  return formatMoney({ currency: 'USD', units: Math.round(value.units / rate) });
}

/** The currency a page asked to read the limits in, or the one the person already chose. */
function readCurrency(value: unknown, fallback: DisplayCurrency): DisplayCurrency {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim().toUpperCase();
  if (text !== 'NGN' && text !== 'USD') {
    throw new CommerceError('invalid_input', 'currency must be NGN or USD');
  }
  return text;
}

/**
 * The person's limits as they read them: every number in the currency they chose,
 * converted at the day's rate, with the bounds of each field converted the same
 * way. The limits themselves are untouched — this is only how they are shown.
 */
export function limitsView(
  limits: PersonLimits,
  rules: Pick<StockRules, 'hardCap'>,
  caps: Pick<Caps, 'perOrder' | 'daily'>,
  rate: number,
): LimitsView {
  const currency = limits.currency;
  const canonical = limitFields(rules, caps);
  const fields = canonical.map((field): PersonLimitField => {
    const native = nativeCurrency(field);
    return {
      ...field,
      floor: convertAmount(field.floor, native, currency, rate),
      ceiling: convertAmount(field.ceiling, native, currency, rate),
      step: convertAmount(field.step, native, currency, rate),
      unit: currency,
      usd: currency === 'USD',
    };
  });
  const shown: Record<string, string> = {};
  for (const field of canonical) {
    shown[field.key] = convertAmount(limits[field.key], nativeCurrency(field), currency, rate);
  }
  return {
    currency,
    fx_rate: rate,
    limits: {
      ...(shown as unknown as Omit<PersonLimits, 'currency' | 'updated_at' | 'send_eth' | 'send_sol'>),
      send_eth: limits.send_eth,
      send_sol: limits.send_sol,
      currency,
      updated_at: limits.updated_at,
    },
    fields,
  };
}

/** One field's text, in the currency the person reads it in, checked against its own floor and ceiling. */
function readField(field: PersonLimitField, value: unknown, currency: DisplayCurrency, rate: number): string {
  const native = nativeCurrency(field);
  const floor = convertAmount(field.floor, native, currency, rate);
  const ceiling = convertAmount(field.ceiling, native, currency, rate);
  if (typeof value !== 'string' || !PLAIN.test(value.trim())) {
    throw new CommerceError('invalid_input', `${field.label} needs a plain number, such as ${floor}`);
  }
  const text = value.trim();
  if (/\.\d{3,}$/.test(text)) {
    throw new CommerceError('invalid_input', `${field.label} carries at most two decimal places`);
  }
  const units = Number(text);
  if (!Number.isFinite(units) || units <= 0) {
    throw new CommerceError('invalid_input', `${field.label} needs a number above zero`);
  }
  if (units < Number(floor)) {
    throw new CommerceError('invalid_input', `${field.label} cannot be lower than ${floor} ${currency}`);
  }
  if (units > Number(ceiling)) {
    throw new CommerceError('invalid_input', `${field.label} cannot be higher than ${ceiling} ${currency} on this deployment`);
  }
  // What the person typed is kept in the unit the limit is enforced in.
  return formatField(field, convertAmount(text, currency, native, rate));
}

/** A number the person already had, kept inside today's slider. */
function carriedField(field: PersonLimitField, text: string): string {
  const units = Number(text);
  if (!Number.isFinite(units) || units <= 0) return formatField(field, field.floor);
  if (units < Number(field.floor)) return formatField(field, field.floor);
  if (units > Number(field.ceiling)) return formatField(field, field.ceiling);
  return formatField(field, text);
}

/**
 * Read what a page or a client sent, refusing anything outside the sliders.
 *
 * The numbers arrive in the currency the person reads them in; each is converted
 * back to the unit it is enforced in before it is checked, and a refusal names
 * the bound in the currency the person was looking at.
 */
export function readPersonLimits(
  input: Record<string, unknown>,
  rules: Pick<StockRules, 'hardCap'>,
  caps: Pick<Caps, 'perOrder' | 'daily'>,
  current?: PersonLimits,
  rate = 1,
): PersonLimits {
  const fields = limitFields(rules, caps);
  // The two native caps are carried: a client that still sends them keeps them,
  // and one that can no longer set them does not wipe them either.
  const carried = current ?? defaultPersonLimits(rules as StockRules, caps);
  const currency = readCurrency(input.currency, carried.currency);
  const out: Record<string, string> = {
    send_eth: typeof input.send_eth === 'string' ? input.send_eth : carried.send_eth,
    send_sol: typeof input.send_sol === 'string' ? input.send_sol : carried.send_sol,
  };
  for (const field of fields) {
    const value = input[field.key];
    // A page that predates a field does not wipe it: what the person already had
    // is carried, kept inside today's slider.
    out[field.key] = value === undefined
      ? carriedField(field, carried[field.key])
      : readField(field, value, currency, rate);
  }
  const read = out as unknown as Omit<PersonLimits, 'currency' | 'updated_at'>;
  if (Number(read.buy_weekly_usd) < Number(read.buy_per_usd)) {
    throw new CommerceError('invalid_input', 'the weekly limit cannot be lower than one buy, or no buy would ever fit');
  }
  return { ...read, currency, updated_at: null };
}

/** Where a person starts: the deployment's defaults, until they say otherwise. */
export function defaultPersonLimits(rules: StockRules, caps: Pick<Caps, 'perOrder' | 'daily'>): PersonLimits {
  const fields = limitFields(rules, caps);
  const ceiling = (key: PersonLimitField['key']) => fields.find((field) => field.key === key)?.ceiling ?? LIMIT_CEILINGS[key];
  const clamp = (value: string, key: PersonLimitField['key']) =>
    Number(value) > Number(ceiling(key)) ? ceiling(key) : value;
  return {
    buy_per_usd: clamp(formatMoney(rules.limits.perBuy), 'buy_per_usd'),
    buy_weekly_usd: clamp(formatMoney(rules.limits.weekly), 'buy_weekly_usd'),
    send_usdc: clamp(unitString(SEND_CAP.usdc, 6), 'send_usdc'),
    shop_per_order: clamp(formatMoney(caps.perOrder), 'shop_per_order'),
    send_eth: clamp(unitString(SEND_CAP.native.base, 18), 'send_eth'),
    send_sol: clamp(unitString(SEND_CAP.native.solana, 9), 'send_sol'),
    currency: 'NGN',
    updated_at: null,
  };
}

/** Stored text into what the rules layer wants, refusing a row nobody could have set legitimately. */
export function rulesForPerson(rules: StockRules, limits: PersonLimits): StockRules {
  const perBuy = parseMoneyWithin(limits.buy_per_usd, 'the per-buy limit');
  const weekly = parseMoneyWithin(limits.buy_weekly_usd, 'the weekly limit');
  return { ...rules, limits: { ...rules.limits, perBuy, weekly } };
}

/**
 * The deployment's caps with the person's own per-order shopping ceiling in place
 * of the shipped one. The number can never exceed the deployment's daily cap, so
 * the caps stay in order and the rolling windows still hold.
 */
export function capsForPerson(caps: Caps, limits: PersonLimits): Caps {
  const perOrder = parseMoneyWithin(limits.shop_per_order, 'the per-order shopping limit', 'NGN');
  if (perOrder.currency !== caps.perOrder.currency) {
    throw new CommerceError('invalid_input', 'the per-order shopping limit is in a different currency than the caps');
  }
  return { ...caps, perOrder: compareMoney(perOrder, caps.daily) > 0 ? caps.daily : perOrder };
}

function parseMoneyWithin(text: string, what: string, currency: Currency = 'USD') {
  try {
    return parseMoney(text, currency);
  } catch (error) {
    throw new CommerceError('invalid_input', `${what} is unreadable: ${(error as Error).message}`);
  }
}

export function sendCaps(limits: PersonLimits): SendCaps {
  try {
    return {
      usdc: parseUnits(limits.send_usdc, 6),
      base: parseUnits(limits.send_eth, 18),
      solana: parseUnits(limits.send_sol, 9),
    };
  } catch (error) {
    throw new CommerceError('invalid_input', `a transfer limit is unreadable: ${(error as Error).message}`);
  }
}

/** The per-transfer cap for one asset, as text, for the answer that names it. */
export function sendCapText(caps: SendCaps, asset: 'usdc' | 'native', chain: 'base' | 'solana'): string {
  if (asset === 'usdc') return unitString(caps.usdc, 6);
  return chain === 'base' ? unitString(caps.base, 18) : unitString(caps.solana, 9);
}
