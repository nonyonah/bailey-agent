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
  /** The cinema's own showtime id, which the booking is made against. */
  readonly showtimeId?: string;
  /** The start time the cinema stated, as its own ISO text. */
  readonly startTime?: string;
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
      ...(text(row.id) === '' ? {} : { showtimeId: text(row.id) }),
      ...(start === '' ? {} : { startTime: start }),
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

/** One ticket row on the cinema's own showtime, with its package when it has one. */
export interface VivaShowtimeTicket {
  /** The price card's own row id, which the booking names. */
  readonly id: string;
  readonly ticketId: string;
  readonly ticketName: string;
  readonly shortName: string;
  readonly price: number;
  readonly ticketPackage: {
    readonly items: readonly { readonly itemId: string; readonly name: string; readonly price: number; readonly quantity: number }[];
    readonly itemParents: readonly unknown[];
    readonly tickets: readonly { readonly ticketId: string; readonly ticketName: string; readonly quantity: number; readonly price: number }[];
  } | null;
}

export interface VivaShowtime {
  readonly id: string;
  readonly cinemaId: string;
  readonly cinema: string;
  readonly film: string;
  readonly startTime: string;
  readonly tickets: readonly VivaShowtimeTicket[];
}

/** The showtime the booking is made against, with the ticket rows it states. */
export async function readVivaShowtime(showtimeId: string, fetchImpl: typeof fetch = fetch): Promise<VivaShowtime | null> {
  const response = await fetchImpl(`https://web.vivacinemas.com/api/max/Showtimes/get-showtime-by-id?showtimeId=${encodeURIComponent(showtimeId)}`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => null) as { data?: Record<string, unknown> } | null;
  const row = payload?.data;
  if (!row || typeof row !== 'object') return null;
  const id = text(row.id);
  const cinemaId = text(row.cinemaId);
  const startTime = text(row.startTime);
  if (id === '' || cinemaId === '' || startTime === '') return null;
  const priceCard = row.priceCard && typeof row.priceCard === 'object' ? row.priceCard as { tickets?: unknown } : {};
  const tickets: VivaShowtimeTicket[] = [];
  for (const raw of Array.isArray(priceCard.tickets) ? priceCard.tickets : []) {
    if (!raw || typeof raw !== 'object') continue;
    const ticket = raw as Record<string, unknown>;
    const ticketId = text(ticket.ticketId);
    const ticketName = text(ticket.ticketName);
    const price = ticket.price;
    if (ticketId === '' || ticketName === '' || typeof price !== 'number' || !Number.isFinite(price)) continue;
    const pkg = ticket.ticketPackage && typeof ticket.ticketPackage === 'object' ? ticket.ticketPackage as Record<string, unknown> : null;
    tickets.push({
      id: text(ticket.id),
      ticketId,
      ticketName,
      shortName: text(ticket.shortName),
      price,
      ticketPackage: pkg === null ? null : {
        items: (Array.isArray(pkg.items) ? pkg.items : []).flatMap((item) => {
          if (!item || typeof item !== 'object') return [];
          const entry = item as Record<string, unknown>;
          const itemId = text(entry.itemId);
          const itemPrice = entry.price;
          const quantity = entry.quantity;
          if (itemId === '' || typeof itemPrice !== 'number' || !Number.isFinite(itemPrice)) return [];
          return [{ itemId, name: text(entry.name), price: itemPrice, quantity: typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 0 ? quantity : 1 }];
        }),
        itemParents: Array.isArray(pkg.itemParents) ? pkg.itemParents : [],
        tickets: (Array.isArray(pkg.tickets) ? pkg.tickets : []).flatMap((child) => {
          if (!child || typeof child !== 'object') return [];
          const entry = child as Record<string, unknown>;
          const childId = text(entry.ticketId);
          const childPrice = entry.price;
          const quantity = entry.quantity;
          if (childId === '' || typeof childPrice !== 'number' || !Number.isFinite(childPrice)) return [];
          return [{ ticketId: childId, ticketName: text(entry.ticketName), quantity: typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 0 ? quantity : 1, price: childPrice }];
        }),
      },
    });
  }
  return { id, cinemaId, cinema: text(row.cinema), film: text(row.film), startTime, tickets };
}

const VIVA_BOOKING_ORIGIN = 'https://max-api.fusionintel.io/api/v1';
let cachedToken: { value: string; expiresAt: number } | null = null;

/**
 * The bearer token the cinema's own booking page sends. It is read from their
 * public script at runtime and never kept in this repository.
 */
export async function vivaBookingToken(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<string> {
  if (cachedToken !== null && cachedToken.expiresAt > now) return cachedToken.value;
  const page = await fetchImpl('https://web.vivacinemas.com/showtimes', { headers: { accept: 'text/html' } });
  if (!page.ok) throw new Error(`viva booking page ${page.status}`);
  const html = await page.text();
  const scripts = [...new Set([...html.matchAll(/src="([^"]+\.js[^"]*)"/g)].map((match) => match[1] as string))];
  const bodies = await Promise.all(scripts.map(async (script) => {
    const response = await fetchImpl(`https://web.vivacinemas.com${script}`, { headers: { accept: 'application/javascript' } }).catch(() => null);
    return response !== null && response.ok ? response.text() : '';
  }));
  for (const js of bodies) {
    const found = /Bearer "\.concat\("([^"]+)"\)/.exec(js);
    if (found && typeof found[1] === 'string' && found[1].length > 20) {
      cachedToken = { value: found[1], expiresAt: now + 30 * 60_000 };
      return found[1];
    }
  }
  throw new Error('the cinema page did not state its booking token');
}

export interface VivaBookingPick {
  readonly name: string;
  readonly quantity: number;
}

export interface VivaBookingGuest {
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone: string;
}

export interface VivaBookingPayload {
  readonly name: string;
  readonly email: string;
  readonly phoneNumber: string;
  readonly cinemaId: string;
  readonly order: {
    readonly amount: number;
    readonly channelId: string;
    readonly sourceId: string;
    readonly itemSales: readonly Record<string, unknown>[];
    readonly ticketSales: readonly Record<string, unknown>[];
    readonly dateTimeReserved: string;
  };
  readonly loyaltyBooking: boolean;
}

const VIVA_CHANNEL_ID = 'channel-1ced71';
const VIVA_SOURCE_ID = 'source-68fe65';

/**
 * The booking the cinema's own page sends: the tickets the person picked, the
 * package lines each one carries, and the guest. The amount is the sum of the
 * ticket prices the page stated, never a number from anywhere else.
 */
export function buildVivaBookingPayload(showtime: VivaShowtime, picks: readonly VivaBookingPick[], guest: VivaBookingGuest): VivaBookingPayload {
  const ticketSales: Record<string, unknown>[] = [];
  const itemSales: Record<string, unknown>[] = [];
  let amount = 0;
  for (const pick of picks) {
    const ticket = showtime.tickets.find((row) => sameName(row.ticketName, pick.name) || sameName(row.shortName, pick.name));
    if (!ticket) throw new Error(`${showtime.cinema} no longer lists ${pick.name} for that showing`);
    if (ticket.ticketPackage !== null && ticket.ticketPackage.itemParents.length > 0) {
      throw new Error(`${ticket.ticketName} asks which type; that is not booked from here yet`);
    }
    amount += ticket.price * pick.quantity;
    if (ticket.ticketPackage === null) {
      ticketSales.push({
        ticketId: ticket.ticketId,
        quantity: pick.quantity,
        ticketPrice: ticket.price,
        priceCardTicketId: ticket.id,
        ticketName: ticket.ticketName,
        amount: ticket.price * pick.quantity,
        showtimeId: showtime.id,
        seatClassId: null,
        seats: [],
      });
      continue;
    }
    for (const child of ticket.ticketPackage.tickets) {
      const quantity = pick.quantity * child.quantity;
      ticketSales.push({
        ticketId: child.ticketId,
        quantity,
        packageTicketId: ticket.ticketId,
        ticketName: child.ticketName,
        showtimeId: showtime.id,
        ticketPrice: child.price,
        priceCardTicketId: ticket.id,
        amount: child.price * quantity,
        seats: [],
      });
    }
    for (const item of ticket.ticketPackage.items) {
      const quantity = pick.quantity * item.quantity;
      itemSales.push({
        itemId: item.itemId,
        packageTicketId: ticket.ticketId,
        amount: item.price * quantity,
        quantity,
        name: item.name,
        price: item.price,
        unit: 1,
      });
    }
  }
  return {
    name: `${guest.firstName} ${guest.lastName}`.trim(),
    email: guest.email,
    phoneNumber: guest.phone,
    cinemaId: showtime.cinemaId,
    order: {
      amount,
      channelId: VIVA_CHANNEL_ID,
      sourceId: VIVA_SOURCE_ID,
      itemSales,
      ticketSales,
      dateTimeReserved: showtime.startTime,
    },
    loyaltyBooking: false,
  };
}

export interface VivaBooking {
  readonly bookingId: string;
  /** The Nomba checkout the cinema opened for this booking. Never sent to the person. */
  readonly paymentUrl: string | null;
}

/** Create the booking at the cinema and read the payment page it opened. */
export async function createVivaBooking(
  input: { readonly showtime: VivaShowtime; readonly picks: readonly VivaBookingPick[]; readonly guest: VivaBookingGuest },
  fetchImpl: typeof fetch = fetch,
  tokenFn: () => Promise<string> = () => vivaBookingToken(fetchImpl),
): Promise<VivaBooking> {
  const payload = buildVivaBookingPayload(input.showtime, input.picks, input.guest);
  const token = await tokenFn();
  const response = await fetchImpl(`${VIVA_BOOKING_ORIGIN}/Bookings/create-booking-with-nomba`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(bookingError(body) || `the cinema answered ${response.status}`);
  const data = body && typeof body.data === 'object' && body.data !== null ? body.data as Record<string, unknown> : {};
  const inner = data.data && typeof data.data === 'object' ? data.data as Record<string, unknown> : {};
  const paymentUrl = text(data.paymentUrl) || text(inner.paymentUrl) || text(body?.paymentUrl);
  const bookingId = text(data.bookingId) || text(inner.bookingId) || text(body?.bookingId);
  if (bookingId === '' && paymentUrl === '') throw new Error('the cinema did not return a booking');
  return { bookingId: bookingId === '' ? paymentUrl : bookingId, paymentUrl: paymentUrl === '' ? null : paymentUrl };
}

function bookingError(body: Record<string, unknown> | null): string {
  if (!body) return '';
  const errors = body.errors && typeof body.errors === 'object' ? body.errors as Record<string, unknown> : null;
  if (errors) {
    const parts = Object.entries(errors).flatMap(([field, messages]) => Array.isArray(messages) ? messages.map((message) => `${field}: ${String(message)}`) : []);
    if (parts.length > 0) return parts.join('; ').slice(0, 300);
  }
  return text(body.message) || text(body.title) || text(body.description);
}

function sameName(left: string, right: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return fold(left) !== '' && fold(left) === fold(right);
}
