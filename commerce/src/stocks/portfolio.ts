/**
 * What a person actually holds, priced the way the plan reads the market: cost
 * from the buys that filled, value from the last price seen, and the difference
 * stated plainly. Positions are read from the ledger, never from a model's memory.
 *
 * Every amount stays an integer until the last line, like the rest of the money
 * code: micro USDC in the middle, cents at the edge.
 */
import type { Money } from '../core/money.ts';
import { formatMoney, moneyFromUnits } from '../core/money.ts';
import { formatAtomic } from './buy.ts';
import { formatPrice } from './signals.ts';

export interface Holding {
  readonly symbol: string;
  readonly decimals: number;
  readonly tokensAtomic: string;
  /** USDC minor units actually spent on this symbol. */
  readonly costUnits: number;
}

export interface PortfolioInput {
  readonly holdings: readonly Holding[];
  readonly prices: ReadonlyMap<string, number | null>;
  readonly spentThisWeek: Money;
  readonly weeklyLimit: Money;
}

export interface PositionView {
  readonly symbol: string;
  readonly tokens: string;
  readonly cost: string;
  readonly price: string | null;
  readonly value: string | null;
  readonly unrealized_pnl: string | null;
  readonly unrealized_pct: number | null;
}

export interface PortfolioView {
  readonly positions: PositionView[];
  readonly total_cost: string;
  readonly total_value: string | null;
  readonly unrealized_pnl: string | null;
  readonly unrealized_pct: number | null;
  readonly week: { readonly spent: string; readonly limit: string; readonly remaining: string };
  readonly summary: string;
}

const CENTS = 100;
const MICROS_PER_CENT = 10_000;

function formatCents(cents: number): string {
  if (cents <= 0) return '0.00';
  return formatMoney(moneyFromUnits(cents, 'USD'));
}

function signedCents(cents: number): string {
  return cents < 0 ? `-${formatCents(-cents)}` : formatCents(cents);
}

function percent(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Value of a holding in micro USDC: atomic tokens times price, at the token's scale. */
function valueMicros(tokensAtomic: string, decimals: number, priceMicros: number): number | null {
  let atomic: bigint;
  try {
    atomic = BigInt(tokensAtomic);
  } catch {
    return null;
  }
  const value = (atomic * BigInt(priceMicros)) / 10n ** BigInt(decimals);
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

export function portfolioView(input: PortfolioInput): PortfolioView {
  let costTotal = 0;
  let valueTotal = 0;
  let everyPriceKnown = true;

  const positions: PositionView[] = input.holdings.map((holding) => {
    const costCents = holding.costUnits;
    costTotal += costCents;
    const priceMicros = input.prices.get(holding.symbol) ?? null;
    const tokens = formatAtomic(BigInt(holding.tokensAtomic || '0'), holding.decimals);
    if (priceMicros === null || priceMicros <= 0) {
      everyPriceKnown = false;
      return { symbol: holding.symbol, tokens, cost: formatCents(costCents), price: null, value: null, unrealized_pnl: null, unrealized_pct: null };
    }
    const value = valueMicros(holding.tokensAtomic || '0', holding.decimals, priceMicros);
    if (value === null) {
      everyPriceKnown = false;
      return { symbol: holding.symbol, tokens, cost: formatCents(costCents), price: formatPrice(priceMicros), value: null, unrealized_pnl: null, unrealized_pct: null };
    }
    const valueCents = Math.round(value / MICROS_PER_CENT);
    valueTotal += valueCents;
    const pnlCents = valueCents - costCents;
    return {
      symbol: holding.symbol,
      tokens,
      cost: formatCents(costCents),
      price: formatPrice(priceMicros),
      value: formatCents(valueCents),
      unrealized_pnl: signedCents(pnlCents),
      unrealized_pct: costCents > 0 ? percent((pnlCents / costCents) * 100) : null,
    };
  });

  const priced = positions.length > 0 && everyPriceKnown;
  const pnlTotal = priced ? valueTotal - costTotal : null;
  const weekRemaining = input.weeklyLimit.units - input.spentThisWeek.units;
  const view: Omit<PortfolioView, 'summary'> = {
    positions,
    total_cost: formatCents(costTotal),
    total_value: priced ? formatCents(valueTotal) : null,
    unrealized_pnl: pnlTotal === null ? null : signedCents(pnlTotal),
    unrealized_pct: pnlTotal === null || costTotal <= 0 ? null : percent((pnlTotal / costTotal) * 100),
    week: {
      spent: formatMoney(input.spentThisWeek),
      limit: formatMoney(input.weeklyLimit),
      remaining: formatCents(weekRemaining > 0 ? weekRemaining : 0),
    },
  };
  return { ...view, summary: describePortfolio(view) };
}

/** A few lines a chat message can carry without becoming a spreadsheet. */
export function describePortfolio(view: Omit<PortfolioView, 'summary'>): string {
  const lines: string[] = [];
  if (view.positions.length === 0) {
    lines.push('Nothing held yet.');
  } else {
    for (const position of view.positions) {
      const worth = position.value === null ? 'no price seen yet' : `${position.value} USDC`;
      const change = position.unrealized_pct === null ? '' : ` (${position.unrealized_pct >= 0 ? '+' : ''}${position.unrealized_pct}%)`;
      lines.push(`${position.symbol}: ${position.tokens} tokens, worth ${worth} against ${position.cost} spent${change}`);
    }
    if (view.total_value !== null) {
      const change = view.unrealized_pct === null ? '' : ` (${view.unrealized_pct >= 0 ? '+' : ''}${view.unrealized_pct}%)`;
      lines.push(`Total: ${view.total_value} USDC against ${view.total_cost} spent${change}`);
    } else {
      lines.push(`Total: ${view.total_cost} spent, not everything is priced yet`);
    }
  }
  lines.push(`This week: ${view.week.spent} of ${view.week.limit} USDC used, ${view.week.remaining} left.`);
  return lines.join('\n');
}
