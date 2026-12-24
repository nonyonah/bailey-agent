/**
 * A room rate Booking.com stated. A line with no naira amount is not a rate.
 */
import { parseMoney, type Money } from '../../core/money.ts';

export interface StatedRoom {
  readonly name: string;
  readonly price: Money;
}

const NAIRA = /(?:₦|NGN)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.(\d{2}))?/;

export function parseRooms(text: string): StatedRoom[] {
  const rooms: StatedRoom[] = [];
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
    const name = line.slice(0, match.index).replace(/[|·\-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (name.length < 2) continue;
    rooms.push({ name: name.slice(0, 80), price });
  }
  return rooms;
}
