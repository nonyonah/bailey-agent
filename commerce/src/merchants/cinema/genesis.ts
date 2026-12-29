/**
 * Genesis showtimes, read from the same filter their buy-tickets page posts.
 *
 * A cinema id that is not on the live location list is not invented. A time
 * is taken from the page. A price is not, because that page does not state one.
 */
import { parseMoney, type Money } from '../../core/money.ts';
import { lagosLabel, weekDates, type VivaShowing } from './viva.ts';

const GENESIS_CINEMA: Readonly<Record<string, string>> = {
  'cinema:genesis:ceddi': '1',
  'cinema:genesis:asaba': '2',
  'cinema:genesis:benin': '3',
  'cinema:genesis:festac': '5',
  'cinema:genesis:maryland': '7',
  'cinema:genesis:owerri': '8',
  'cinema:genesis:port-harcourt': '9',
  'cinema:genesis:warri': '10',
  'cinema:genesis:lekki-purple': '11',
  'cinema:genesis:awka': '12',
  'cinema:genesis:uyo': '13',
};

const AJAX = 'https://genesiscinemas.com/wp-admin/admin-ajax.php';

/**
 * The booking fee the Genesis review basket adds, flat per order: the guest
 * ticket step does not state it, the basket does (read live at Lekki Purple,
 * Maryland and Festival: one ticket ₦14,000 → ₦14,200, two ₦28,000 → ₦28,200).
 * The quote carries it so its total is the total the person is asked to pay.
 */
export const GENESIS_BOOKING_FEE = '200.00';

export function genesisCinemaId(branchId: string): string | null {
  return GENESIS_CINEMA[branchId] ?? null;
}

export function formatGenesisDay(branchId: string, html: string, date: string): VivaShowing[] {
  if (!genesisCinemaId(branchId)) return [];
  const showings: VivaShowing[] = [];
  // The page states each showtime twice: once in the visible list and once in
  // the hidden category copy. Keep the first and skip its copy.
  const seen = new Set<string>();
  const push = (showing: VivaShowing): void => {
    const key = showing.perfcode ? `p:${showing.perfcode}` : `t:${showing.film}|${showing.when}`;
    if (seen.has(key)) return;
    seen.add(key);
    showings.push(showing);
  };
  const blocks = html.split(/<h[1-6][^>]*>/i).slice(1);
  const titles = [...html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)];
  blocks.forEach((block, index) => {
    const film = strip(titles[index]?.[1] ?? '');
    if (film === '') return;
    const booked = [...block.matchAll(/href="(https?:\/\/[^"]+\/booknow\/(\d+))"[^>]*>\s*(\d{1,2}:\d{2})/gi)];
    if (booked.length > 0) {
      for (const match of booked) {
        const time = clock(match[3] ?? '');
        const when = lagosLabel(date, time);
        if (time === '' || when === '') continue;
        push({ branchId, film, when, screen: '', tickets: [], perfcode: match[2], bookUrl: match[1] });
      }
      return;
    }
    const times = [...block.matchAll(/>(\d{1,2}:\d{2})\s*</g)].map((match) => match[1]!).filter((time, at, all) => all.indexOf(time) === at);
    if (times.length === 0) {
      if (/sold out/i.test(block)) push({ branchId, film, when: `${date} sold out`, screen: '', tickets: [] });
      return;
    }
    for (const time of times) {
      const when = lagosLabel(date, time);
      if (when === '') continue;
      push({ branchId, film, when, screen: '', tickets: [] });
    }
  });
  return showings;
}

export async function readGenesisWeek(branchId: string, now = new Date(), fetchImpl: typeof fetch = fetch): Promise<VivaShowing[]> {
  const cinemaId = genesisCinemaId(branchId);
  if (!cinemaId) return [];
  const days = await Promise.all(weekDates(now).map(async (date) => {
    const body = new URLSearchParams({
      action: 'jacro_filter_result',
      film_date: date,
      film_type: 'Now Showing',
      cinema_id: cinemaId,
    });
    const response = await fetchImpl(AJAX, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    if (!response.ok) throw new Error(`genesis schedule ${response.status}`);
    const payload = await response.json() as { html?: unknown };
    return formatGenesisDay(branchId, typeof payload.html === 'string' ? payload.html : '', date);
  }));
  return days.flat();
}

export interface GenesisTicket {
  readonly name: string;
  readonly naira: string;
  readonly code: string;
}

/** Ticket lines the booking step stated. A price that is not exact naira is left out. */
export function genesisTickets(html: string): GenesisTicket[] {
  const tickets: GenesisTicket[] = [];
  for (const block of html.split('ticket_data[').slice(1)) {
    const name = /'description':\s*"([^"]+)"/.exec(block)?.[1]?.replace(/\s+/g, ' ').trim() ?? '';
    const price = /'price':\s*([0-9]+(?:\.[0-9]+)?)/.exec(block)?.[1] ?? '';
    const code = /"tpcode":\s*"([^"]+)"/.exec(block)?.[1] ?? '';
    const naira = exactNaira(price);
    if (name === '' || naira === null) continue;
    tickets.push({ name, naira, code });
  }
  return tickets;
}

export function genesisSiteCode(html: string): string | null {
  return /\/sales\/([A-Z0-9]+)\/book\?perfcode=/.exec(html)?.[1] ?? null;
}

/**
 * The ticket list on the guest booking step for one showing.
 *
 * Continue as guest is on that page. It is hidden until the login box is
 * dismissed, then the ticket step states the naira amount. This does not hold
 * a seat and does not open Paystack.
 */
export async function readGenesisQuote(
  branchId: string,
  date: string,
  film: string,
  time: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ tickets: GenesisTicket[]; perfcode: string; bookUrl: string } | null> {
  const cinemaId = genesisCinemaId(branchId);
  if (!cinemaId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const body = new URLSearchParams({
    action: 'jacro_filter_result',
    film_date: date,
    film_type: 'Now Showing',
    cinema_id: cinemaId,
  });
  const response = await fetchImpl(AJAX, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
  });
  if (!response.ok) throw new Error(`genesis schedule ${response.status}`);
  const payload = await response.json() as { html?: unknown };
  const showing = formatGenesisDay(branchId, typeof payload.html === 'string' ? payload.html : '', date)
    .find((row) => sameName(row.film, film) && row.when.includes(time) && row.perfcode && row.bookUrl);
  if (!showing?.bookUrl || !showing.perfcode) return null;
  const book = await fetchImpl(showing.bookUrl, { headers: { accept: 'text/html' } });
  if (!book.ok) throw new Error(`genesis book ${book.status}`);
  const site = genesisSiteCode(await book.text());
  if (!site) return { tickets: [], perfcode: showing.perfcode, bookUrl: showing.bookUrl };
  const tickets = await fetchImpl(
    `https://eu.internet-ticketing.com/sales/${site}/actual_book?perfcode=${showing.perfcode}&nodecorators=1`,
    { headers: { accept: 'text/html' } },
  );
  if (!tickets.ok) throw new Error(`genesis tickets ${tickets.status}`);
  return { tickets: genesisTickets(await tickets.text()), perfcode: showing.perfcode, bookUrl: showing.bookUrl };
}

/** The booking session a Genesis basket link carries, or null when it carries none. */
export function genesisSessionId(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.toLowerCase().endsWith('internet-ticketing.com')) return null;
    const id = parsed.searchParams.get('sessionid_websales') ?? '';
    return /^[A-Za-z0-9]{8,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The final total the Genesis review basket states before Paystack. The basket
 * adds its own booking fee, so this is the number the person is asked to pay.
 */
export function genesisBasketTotal(text: string): Money | null {
  const flat = text.replace(/\s+/g, ' ');
  const match = /Total to pay by (?:card|transfer)\s*₦?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i.exec(flat)
    ?? /Grand Totals\s*(?:\d+\s*)?₦\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i.exec(flat);
  if (!match) return null;
  const naira = match[1]!.replace(/,/g, '');
  try {
    return parseMoney(naira, 'NGN');
  } catch {
    return null;
  }
}

function sameName(left: string, right: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return fold(left) !== '' && fold(left) === fold(right);
}

function clock(value: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return '';
  return `${match[1]!.padStart(2, '0')}:${match[2]}`;
}

function exactNaira(value: string): string | null {
  // The ticket step writes some prices with trailing zeros (`17000.000000` on
  // the combo tickets at Festival and Maryland); a price with a fraction of a
  // kobo is still not exact naira and is left out.
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const fraction = (match[2] ?? '').padEnd(2, '0');
  if (/[^0]/.test(fraction.slice(2))) return null;
  const formatted = `${match[1]}.${fraction.slice(0, 2)}`;
  return Number(formatted) > 0 ? formatted : null;
}

function strip(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
