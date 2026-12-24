/**
 * A fare the airline page stated. A line with no naira amount is not a fare.
 */
import { parseMoney, type Money } from '../../core/money.ts';

export interface StatedFare {
  readonly airline: string;
  readonly price: Money;
}

const NAIRA = /(?:₦|NGN)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.(\d{2}))?/;

export function parseFares(text: string): StatedFare[] {
  const fares: StatedFare[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const match = NAIRA.exec(line);
    if (!match) continue;
    const whole = (match[1] ?? '').replace(/,/g, '');
    const fraction = match[2] ?? '';
    let price: Money;
    try {
      price = parseMoney(fraction === '' ? whole : `${whole}.${fraction}`, 'NGN');
    } catch {
      continue;
    }
    const airline = line.slice(0, match.index).replace(/[|·\-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (airline.length < 2) continue;
    fares.push({ airline: airline.slice(0, 80), price });
  }
  return fares;
}

/** The lowest fare the page stated. Empty text, or a page still searching, is not a fare. */
export function lowestFare(text: string): StatedFare | null {
  const fares = parseFares(text);
  if (fares.length === 0) return null;
  return fares.reduce((lowest, fare) => (fare.price.units < lowest.price.units ? fare : lowest));
}
