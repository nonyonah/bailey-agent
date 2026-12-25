/**
 * This week's Viva films, read from their own schedule.
 *
 * Times are shifted to Lagos. A ticket line is what their price card stated,
 * not a checkout total. A cinema that is not in this map is not invented.
 */

export interface VivaTicket {
  readonly name: string;
  readonly naira: number;
}

export interface VivaShowing {
  readonly branchId: string;
  readonly film: string;
  readonly when: string;
  readonly screen: string;
  readonly tickets: readonly VivaTicket[];
  /** Genesis booknow id, when that schedule stated one. */
  readonly perfcode?: string;
  /** Genesis booknow page, used to read the ticket list. Never sent to the person. */
  readonly bookUrl?: string;
}

const VIVA_CINEMA_ID: Readonly<Record<string, string>> = {
  'cinema:viva:enugu': 'viv-a3972994',
  'cinema:viva:ibadan': 'viv-353d0dd9',
  'cinema:viva:ilorin': 'viv-8a416f84',
  'cinema:viva:ota': 'viv-f55b99bf',
  'cinema:viva:ikeja': 'viv-27fd41dc',
  'cinema:viva:lekki': 'viv-6ac91519',
};

const LAGOS = 'Africa/Lagos';

export function vivaCinemaId(branchId: string): string | null {
  return VIVA_CINEMA_ID[branchId] ?? null;
}

export function weekRange(now: Date): { from: string; to: string } {
  const from = lagosDate(now);
  const to = lagosDate(new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000));
  return { from, to };
}

/** The seven Lagos dates a week schedule covers, starting today. */
export function weekDates(now = new Date()): string[] {
  const [year, month, day] = lagosDate(now).split('-').map(Number);
  const start = Date.UTC(year!, month! - 1, day!, 12);
  return Array.from({ length: 7 }, (_, index) => lagosDate(new Date(start + index * 24 * 60 * 60 * 1000)));
}

/** A date and a clock the cinema stated, labelled in Lagos. `22.30` and `22:30` both count. */
export function lagosLabel(date: string, hours: string): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const clock = /^(\d{1,2})[:.](\d{2})$/.exec(hours.trim());
  if (!day || !clock) return '';
  const at = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), Number(clock[1]) - 1, Number(clock[2])));
  if (Number.isNaN(at.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: LAGOS,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at).replace(',', '');
}

export function formatVivaWeek(branchId: string, payload: unknown, now = new Date()): VivaShowing[] {
  if (!vivaCinemaId(branchId)) return [];
  const rows = rowsOf(payload);
  const showings: VivaShowing[] = [];
  for (const row of rows) {
    const film = text(row.film);
    const start = text(row.startTime);
    if (film === '' || start === '') continue;
    const when = lagosWhen(start, now);
    if (when === '') continue;
    showings.push({
      branchId,
      film,
      when,
      screen: text(row.screen),
      tickets: ticketsOf(row.priceCard),
    });
  }
  return showings;
}

export async function readVivaWeek(branchId: string, now = new Date()): Promise<VivaShowing[]> {
  const cinemaId = vivaCinemaId(branchId);
  if (!cinemaId) return [];
  const { from, to } = weekRange(now);
  const url = `https://web.vivacinemas.com/api/max/Showtimes/get-showtimes?DateFrom=${from}&DateTo=${to}&cinemaId=${cinemaId}`;
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`viva schedule ${response.status}`);
  return formatVivaWeek(branchId, await response.json(), now);
}

function rowsOf(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object');
}

function ticketsOf(priceCard: unknown): VivaTicket[] {
  if (!priceCard || typeof priceCard !== 'object') return [];
  const tickets = (priceCard as { tickets?: unknown }).tickets;
  if (!Array.isArray(tickets)) return [];
  const seen = new Set<string>();
  const lines: VivaTicket[] = [];
  for (const ticket of tickets) {
    if (!ticket || typeof ticket !== 'object') continue;
    const name = text((ticket as { ticketName?: unknown }).ticketName);
    const naira = (ticket as { price?: unknown }).price;
    if (name === '' || typeof naira !== 'number' || !Number.isFinite(naira)) continue;
    const key = `${name}:${naira}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push({ name, naira });
  }
  return lines;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function lagosDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: LAGOS, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function lagosWhen(start: string, now: Date): string {
  const at = new Date(start);
  if (Number.isNaN(at.getTime())) return '';
  const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  if (at < new Date(now.getTime() - 60 * 60 * 1000) || at > end) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: LAGOS,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at).replace(',', '');
}
