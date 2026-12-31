/**
 * How often a page is worth reading again.
 *
 * A page the person was just handed is read quickly while they are paying, then
 * less often, and not at all after a day. A handed-off page is not polled every
 * 15 seconds for two weeks.
 */
import { paymentWatchUrl } from '../payments/pagewatch.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Back off a page the person was handed, and stop after a day. */
function handedWatchInterval(ageMs: number): number | null {
  if (ageMs >= DAY) return null;
  if (ageMs >= 6 * HOUR) return 2 * HOUR;
  if (ageMs >= HOUR) return 30 * MINUTE;
  if (ageMs >= 15 * MINUTE) return 5 * MINUTE;
  if (ageMs >= 2 * MINUTE) return MINUTE;
  return 15_000;
}

export function observationIntervalMs(
  status: string,
  statusUrl?: string | null,
  handedOff = false,
  ageMs = 0,
): number | null {
  if (status === 'awaiting_user' && (paymentWatchUrl(statusUrl) || handedOff)) {
    return handedWatchInterval(Math.max(0, ageMs));
  }
  if (status === 'awaiting_user') return 30 * MINUTE;
  if (status === 'paid' || status === 'placed') return HOUR;
  return null;
}
