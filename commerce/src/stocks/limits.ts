/**
 * Stock spend rules, enforced in code and never by the model.
 *
 * Four ceilings, and the tightest one always wins: the operator's hard cap from
 * the environment, the deployment's per-buy limit, the user's weekly limit, and
 * the symbol allowlist. Anything refused throws a `CommerceError` carrying the
 * reason in plain words, so a chat answer never has to invent one.
 *
 * These sit beside `core/limits.ts` rather than inside it: those caps are naira
 * for shopping orders, these are USDC for onchain buys, and merging them would
 * make one wrong currency check spend the other's budget.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney, parseMoney, type Money } from '../core/money.ts';

export const FREQUENCIES = { daily: 86_400, weekly: 604_800 } as const;
export type Frequency = keyof typeof FREQUENCIES;

export type StockNetwork = 'sepolia' | 'mainnet';

export interface StockLimits {
  /** Largest single buy, in USDC. */
  readonly perBuy: Money;
  /** Rolling seven-day total, in USDC. */
  readonly weekly: Money;
  /** Upper-case symbols allowed; empty means any stock the catalogue lists. */
  readonly symbols: readonly string[];
}

export interface StockRules {
  /** The global kill switch. Off means no plan runs and no quote is made. */
  readonly enabled: boolean;
  readonly network: StockNetwork;
  readonly limits: StockLimits;
  /** The operator's ceiling. No per-user configuration can raise it. */
  readonly hardCap: Money;
  readonly slippageBps: number;
}

export function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = String(env[name] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function usd(env: NodeJS.ProcessEnv, name: string, fallback: string): Money {
  try {
    return parseMoney(String(env[name] ?? fallback).trim(), 'USD');
  } catch (error) {
    throw new Error(`${name} must be a positive USD amount with at most two decimals: ${(error as Error).message}`);
  }
}

/** Read the rules once at boot, so a bad value fails in front of the operator. */
export function stockRulesFromEnv(env: NodeJS.ProcessEnv = process.env): StockRules {
  const network = String(env.NETWORK ?? 'sepolia').trim().toLowerCase();
  if (network !== 'sepolia' && network !== 'mainnet') {
    throw new Error('NETWORK must be sepolia or mainnet');
  }
  const hardCap = usd(env, 'MAX_MAINNET_USD_PER_BUY', '5');
  const perBuy = usd(env, 'STOCKS_PER_BUY_USD', '2');
  const weekly = usd(env, 'STOCKS_WEEKLY_USD', '10');
  const symbols = String(env.STOCKS_SYMBOLS ?? '')
    .split(',')
    .map((symbol) => symbol.trim().toUpperCase())
    .filter((symbol) => symbol.length > 0);
  const slippageBps = Number(env.STOCKS_SLIPPAGE_BPS ?? 100);
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 500) {
    throw new Error('STOCKS_SLIPPAGE_BPS must be a whole number from 10 to 500');
  }
  const rules: StockRules = {
    enabled: flag(env, 'STOCKS_ENABLED'),
    network,
    limits: { perBuy, weekly, symbols: [...new Set(symbols)] },
    hardCap,
    slippageBps,
  };
  // A boot-time sanity check, not a spend decision: the checks below still run per buy.
  if (perBuy.currency !== 'USD' || weekly.currency !== 'USD' || hardCap.currency !== 'USD') {
    throw new Error('stock limits must be USD');
  }
  return rules;
}

/** What is left in the rolling week after what has already been spent. */
export function remainingThisWeek(limits: StockLimits, spentThisWeek: Money): Money {
  if (spentThisWeek.currency !== limits.weekly.currency) {
    throw new CommerceError('invalid_input', 'the weekly spend and the weekly limit are in different currencies');
  }
  const left = limits.weekly.units - spentThisWeek.units;
  return { currency: 'USD', units: left > 0 ? left : 0 };
}

/**
 * Refuse before a quote is made or a transaction is built. Pure: the caller
 * supplies what this week already spent, so the rule can be unit-tested without
 * a database. Throws `CommerceError` with the reason in plain words.
 */
export function assertStockBuy(input: {
  readonly symbol: string;
  readonly amount: Money;
  readonly spentThisWeek: Money;
  readonly rules: StockRules;
}): void {
  const { symbol, amount, spentThisWeek, rules } = input;
  if (!rules.enabled) {
    throw new CommerceError('forbidden', 'stock trading is switched off on this deployment; nothing was bought');
  }
  if (amount.currency !== 'USD') {
    throw new CommerceError('invalid_input', 'stock buys are priced in USDC only');
  }
  if (!Number.isSafeInteger(amount.units) || amount.units <= 0) {
    throw new CommerceError('invalid_input', 'a buy needs a positive USDC amount');
  }
  const wanted = String(symbol ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{0,9}$/.test(wanted)) {
    throw new CommerceError('invalid_input', 'a stock symbol is required, such as AAPLc');
  }
  const allowed = rules.limits.symbols;
  if (allowed.length > 0 && !allowed.includes(wanted)) {
    throw new CommerceError('forbidden', `${wanted} is not on the allowed list; this account may buy ${allowed.join(', ')}`);
  }
  if (amount.units > rules.hardCap.units) {
    throw new CommerceError(
      'spend_cap',
      `the operator's ceiling is ${formatMoney(rules.hardCap)} USDC per buy; ${formatMoney(amount)} was asked for`,
      { limit: 'hard_cap' },
    );
  }
  if (amount.units > rules.limits.perBuy.units) {
    throw new CommerceError(
      'spend_cap',
      `this account may buy at most ${formatMoney(rules.limits.perBuy)} USDC at a time; ${formatMoney(amount)} was asked for`,
      { limit: 'per_buy' },
    );
  }
  if (spentThisWeek.currency !== amount.currency) {
    throw new CommerceError('invalid_input', 'the weekly spend and this buy are in different currencies');
  }
  if (spentThisWeek.units + amount.units > rules.limits.weekly.units) {
    const left = remainingThisWeek(rules.limits, spentThisWeek);
    throw new CommerceError(
      'spend_cap',
      `this account may spend ${formatMoney(rules.limits.weekly)} USDC a week; ${formatMoney(left)} is left and ${formatMoney(amount)} was asked for`,
      { limit: 'weekly' },
    );
  }
}
