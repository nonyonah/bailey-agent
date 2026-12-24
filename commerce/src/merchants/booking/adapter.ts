/**
 * Booking.com, for a room. Not opencommerce, and not a link in chat.
 *
 * City, check-in, check-out and how many guests are asked. Name, email and
 * phone are asked before a quote. A rate is quoted only when Booking.com's
 * page stated one. A naira amount written here would be a guess.
 */
import type {
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import { CommerceError } from '../../core/errors.ts';
import { hashTerms } from '../../core/ids.ts';
import { askFor, type AskedField } from '../ask.ts';
import type { BrowserProvider } from '../../browser/session.ts';
import { readBookingPage } from './page.ts';
import { parseRooms, type StatedRoom } from './parse.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const STAY_FIELDS: readonly AskedField[] = [
  { field: 'city', ask: 'Ask which city the hotel is in. Do not assume Lagos.' },
  { field: 'check_in', ask: 'Ask the check-in date, as YYYY-MM-DD.' },
  { field: 'check_out', ask: 'Ask the check-out date, as YYYY-MM-DD.' },
  { field: 'guests', ask: 'Ask how many guests. Do not assume one.' },
];

const GUEST_FIELDS: readonly AskedField[] = [
  { field: 'name', ask: 'Ask the name on the booking.' },
  { field: 'email', ask: 'Ask the email the confirmation should go to.' },
  { field: 'phone', ask: 'Ask the phone number the hotel should use.' },
];

const STAY_EXTRA_FIELDS: readonly AskedField[] = [
  {
    field: 'payment_method',
    ask: 'Read which ways that listing can be paid: pay now, pay later, or pay at the property. Ask which they want. Do not assume. pay_at_property reserves the room; they show the confirmation email at check-in and pay the hotel. pay_now and pay_later are paid online. Pass pay_now, pay_later, or pay_at_property.',
  },
  {
    field: 'special_requests',
    ask: 'Ask if they have a special request for the hotel. None is an answer. Do not invent one. Ask about a car or a shuttle only when that listing offers one.',
  },
];

const STAY_PAYMENTS = new Set(['pay_now', 'pay_later', 'pay_at_property']);

export interface Stay {
  readonly city: string;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly guests: number;
}

export function hotelItemId(name: string, stay: Stay): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `booking:${slug || 'room'}:${encodeURIComponent(stay.city)}:${stay.checkIn}:${stay.checkOut}:${stay.guests}`;
}

export function stayFromItemId(id: string): Stay {
  const parts = id.split(':');
  if (parts[0] !== 'booking' || parts.length !== 6) {
    throw new CommerceError('not_found', 'that is not a Booking.com room');
  }
  const guests = Number(parts[5]);
  return {
    city: decodeURIComponent(parts[2] ?? ''),
    checkIn: parts[3] ?? '',
    checkOut: parts[4] ?? '',
    guests: Number.isFinite(guests) ? guests : 0,
  };
}

export class BookingAdapter implements MerchantAdapter {
  readonly id = 'booking';
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['paystack', 'card_vault'];
  readonly allowlist = ['www.booking.com', 'booking.com'];
  /** Page text from Booking.com. Absent until that page is driven. */
  readonly #readPage: ((stay: Stay) => Promise<string>) | null;
  readonly #now: () => number;

  constructor(options: { readPage?: (stay: Stay) => Promise<string>; provider?: BrowserProvider; now?: () => number } = {}) {
    this.#readPage = options.readPage ?? (options.provider ? (stay) => readBookingPage(options.provider!, stay) : null);
    this.#now = options.now ?? Date.now;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const stay = stayOf(input, context.city);
    const missing = missingStay(stay);
    if (missing.length > 0) {
      throw askFor(missing, 'a hotel is booked on Booking.com, and it needs the stay they named');
    }
    const rooms = await this.#rooms(stay);
    if (rooms.length === 0) {
      throw new CommerceError('store_unavailable', 'Booking.com has not stated a rate for that stay', {
        needs: 'price',
        say_this: 'Booking.com has not stated a rate for that stay. Do not invent one, and do not send a Booking.com link. This is not a silence and not an opencommerce search.',
        ask: 'Read the rate from Booking.com before showing a room. Do not invent one, and do not send a Booking.com link. This is not an opencommerce search.',
      });
    }
    return {
      items: rooms.slice(0, input.limit).map((room) => ({
        id: hotelItemId(room.name, stay),
        merchant: this.id,
        title: `${room.name}, ${stay.city}, ${stay.checkIn} to ${stay.checkOut}, ${stay.guests} guest${stay.guests === 1 ? '' : 's'}`,
        price: room.price,
        image: '',
        url: '',
      })),
      cached: false,
      note: 'These are Booking.com rates the page stated, not a link and not opencommerce. Ask which room, then their name, email and phone. Read whether that listing is pay now, pay later, or pay at the property, and ask which they want. Ask special requests. Ask about a car or shuttle only when the listing offers one. Do not send a Booking.com link. The only link is the Agentcard approval link, and only when they are paying online.',
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const stay = stayFromItemId(id);
    return {
      id,
      merchant: this.id,
      title: `${id.split(':')[1]?.replace(/-/g, ' ') ?? 'room'}, ${stay.city}`,
      price: { currency: 'NGN', units: 0 },
      image: '',
      url: '',
      variants: [],
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    const stay = stayFromItemId(request.itemId);
    const missingGuest = missingGuestOf(request.guest);
    const missingExtra = missingStayExtra(request.paymentMethod, request.requests);
    if (missingStay(stay).length > 0 || missingGuest.length > 0 || missingExtra.length > 0) {
      throw askFor(
        [...missingStay(stay), ...missingGuest, ...missingExtra],
        'Booking.com will not hold a room until they have answered',
      );
    }
    const rooms = await this.#rooms(stay);
    const room = rooms.find((entry) => hotelItemId(entry.name, stay) === request.itemId);
    if (!room) {
      throw new CommerceError('store_unavailable', 'Booking.com has not stated a rate for that room', {
        needs: 'price',
        say_this: 'Booking.com has not stated a rate for that room. Do not invent one, and do not send a Booking.com link. This is not a silence.',
        ask: 'Read the rate from Booking.com before quoting. Do not invent one, and do not send a Booking.com link.',
      });
    }
    // The page stated this amount for the stay. Multiplying it by nights would be a guess.
    const total = room.price;
    const now = this.#now();
    return {
      merchant: this.id,
      itemId: request.itemId,
      title: room.name,
      quantity: request.quantity,
      unitPrice: room.price,
      subtotal: total,
      fees: { delivery: { currency: total.currency, units: 0 }, service: { currency: total.currency, units: 0 }, other: [] },
      total,
      totalIsFinal: request.paymentMethod !== 'pay_at_property',
      paymentMethod: request.paymentMethod ?? 'pay_at_property',
      mode: 'handoff',
      delivery: {
        summary: `${stay.city}, ${stay.checkIn} to ${stay.checkOut}, ${request.guest?.name ?? ''}`.trim(),
        targetHash: hashTerms({ stay, guest: request.guest }),
      },
      createdAt: now,
      expiresAt: now + 90_000,
    };
  }

  async startOrder(_request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    throw new CommerceError(
      'store_unavailable',
      'Booking.com is finished in Bailey\'s browser after they pick the payment that listing offers. That step is not in place yet, so this does not send a link and does not pretend the room is held.',
      {
        needs: 'booking',
        say_this: 'Booking.com is finished in Bailey\'s browser after they pick the payment that listing offers. That step is not in place yet, so this does not send a link and does not pretend the room is held. This is not a silence.',
      },
    );
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }

  async #rooms(stay: Stay): Promise<StatedRoom[]> {
    if (!this.#readPage) return [];
    return parseRooms(await this.#readPage(stay));
  }
}

export function stayOf(input: Pick<SearchInput, 'checkIn' | 'checkOut' | 'adults'>, city: string | undefined): Stay {
  return {
    city: (city ?? '').trim(),
    checkIn: (input.checkIn ?? '').trim(),
    checkOut: (input.checkOut ?? '').trim(),
    guests: typeof input.adults === 'number' ? Math.trunc(input.adults) : 0,
  };
}

export function missingStay(stay: Stay): AskedField[] {
  const missing: AskedField[] = [];
  if (stay.city === '') missing.push(STAY_FIELDS[0]!);
  if (!DATE.test(stay.checkIn)) missing.push(STAY_FIELDS[1]!);
  if (!DATE.test(stay.checkOut) || stay.checkOut <= stay.checkIn) missing.push(STAY_FIELDS[2]!);
  if (!Number.isInteger(stay.guests) || stay.guests < 1 || stay.guests > 9) missing.push(STAY_FIELDS[3]!);
  return missing;
}

function missingStayExtra(method: string | undefined, requests: string | undefined): AskedField[] {
  const missing: AskedField[] = [];
  if (!method || !STAY_PAYMENTS.has(method)) missing.push(STAY_EXTRA_FIELDS[0]!);
  if ((requests ?? '').trim() === '') missing.push(STAY_EXTRA_FIELDS[1]!);
  return missing;
}

function missingGuestOf(guest: QuoteRequest['guest']): AskedField[] {
  if (!guest) return [...GUEST_FIELDS];
  const missing: AskedField[] = [];
  if (guest.name.trim() === '') missing.push(GUEST_FIELDS[0]!);
  if (guest.email.trim() === '') missing.push(GUEST_FIELDS[1]!);
  if (guest.phone.trim() === '') missing.push(GUEST_FIELDS[2]!);
  return missing;
}


