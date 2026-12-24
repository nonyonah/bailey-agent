/**
 * Wakanow's page, kept for when its API key arrives. It is not registered:
 * the page never returned a fare, and travel is opencommerce until that key does.
 * Travu is an API we do not have a key for, so it is named and not searched.
 *
 * Origin, destination, date and how many adults are asked. The traveler's name,
 * date of birth, gender, email and phone are asked before a quote. A fare is
 * quoted only when Wakanow's page stated one. A naira amount written here would
 * be a guess.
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
import { airportOf } from './airports.ts';
import { lowestFare, type StatedFare } from './parse.ts';

export interface FlightRoute {
  readonly origin: string;
  readonly destination: string;
  readonly date: string;
  readonly adults: number;
}

const ZERO = { currency: 'NGN' as const, units: 0 };
const TRAVELER_FIELDS: readonly AskedField[] = [
  { field: 'name', ask: 'Ask the name on their ID.' },
  { field: 'date_of_birth', ask: 'Ask the date of birth on their ID, as YYYY-MM-DD.' },
  { field: 'gender', ask: 'Ask the gender on their ID, m or f.' },
  { field: 'email', ask: 'Ask the email the ticket should go to.' },
  { field: 'phone', ask: 'Ask the phone number the airline should use.' },
];

export class FlightsAdapter implements MerchantAdapter {
  readonly id = 'flights';
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['paystack', 'bank_transfer'];
  readonly allowlist = ['www.wakanow.com', 'wakanow.com'];
  /** Page text from Wakanow. Absent in production until the page is driven. */
  readonly #readPage: ((url: string) => Promise<string>) | null;
  readonly #now: () => number;

  constructor(options: { readPage?: (url: string) => Promise<string>; now?: () => number } = {}) {
    this.#readPage = options.readPage ?? null;
    this.#now = options.now ?? Date.now;
  }

  async search(input: SearchInput, _context: MerchantContext): Promise<SearchResult> {
    const missing = missingRoute(input);
    if (missing.length > 0) {
      throw askFor(missing, 'a flight search needs the route they named');
    }
    const route = routeOf(input);
    const url = wakanowUrl(route);
    return {
      items: [
        {
          id: flightItemId(route),
          merchant: this.id,
          title: `Wakanow, ${route.origin} to ${route.destination} on ${route.date}, ${route.adults} adult${route.adults === 1 ? '' : 's'}. This is not a fare.`,
          price: ZERO,
          image: '',
          url,
        },
      ],
      cached: false,
      note: 'These are choices, not links. Do not send a store page. Ask which one they want, then the traveler’s name, date of birth, gender, email and phone. Do not invent a fare. Travu’s API is not connected.',
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const route = parseFlightItemId(id);
    return {
      id,
      merchant: this.id,
      title: `Wakanow ${route.origin} to ${route.destination}`,
      price: ZERO,
      image: '',
      url: wakanowUrl(route),
      variants: [],
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    const route = parseFlightItemId(request.itemId);
    const missing = missingTraveler(request.traveler);
    if (missing.length > 0) {
      throw askFor(missing, 'Wakanow will not hold a seat until they have answered');
    }
    const url = wakanowUrl(route);
    const text = this.#readPage ? await this.#readPage(url) : '';
    const fare = lowestFare(text);
    if (!fare) {
      throw new CommerceError('store_unavailable', 'Wakanow has not stated a fare yet', {
        needs: 'price',
        ask: 'Read the fare from the Wakanow page before quoting a total. Do not invent one. Travu is not connected.',
        search_url: url,
      });
    }
    return this.#terms(request, route, fare, url);
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    const route = parseFlightItemId(request.terms.itemId);
    return { merchantOrderId: `handoff_${route.origin}${route.destination}`, url: wakanowUrl(route) };
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }

  #terms(request: QuoteRequest, route: FlightRoute, fare: StatedFare, url: string): QuoteTerms {
    const now = this.#now();
    const zero = ZERO;
    return {
      merchant: this.id,
      itemId: request.itemId,
      title: `${fare.airline}, ${route.origin} to ${route.destination} on ${route.date}. Pay on Wakanow by card or transfer after they say yes to this fare.`,
      quantity: 1,
      unitPrice: fare.price,
      subtotal: fare.price,
      fees: { delivery: zero, service: zero, other: [] },
      total: fare.price,
      totalIsFinal: false,
      paymentMethod: 'paystack',
      mode: 'handoff',
      delivery: {
        summary: 'a ticket, not a delivery',
        targetHash: hashTerms(request.delivery),
      },
      createdAt: now,
      expiresAt: now + 90_000,
    };
  }
}

export function wakanowUrl(route: FlightRoute): string {
  const params = new URLSearchParams({
    origin: route.origin,
    destination: route.destination,
    departureDate: route.date,
    tripType: 'one-way',
    cabin: 'economy',
    adults: String(route.adults),
    children: '0',
    infants: '0',
  });
  return `https://www.wakanow.com/flights/search?${params.toString()}`;
}

export function flightItemId(route: FlightRoute): string {
  return `wakanow:${route.origin}:${route.destination}:${route.date}:${route.adults}`;
}

export function parseFlightItemId(itemId: string): FlightRoute {
  const parts = itemId.split(':');
  if (parts.length !== 5 || parts[0] !== 'wakanow') {
    throw new CommerceError('not_found', 'that is not a Wakanow search on the list');
  }
  const origin = parts[1] ?? '';
  const destination = parts[2] ?? '';
  const date = parts[3] ?? '';
  const adults = Number(parts[4]);
  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination) || origin === destination) {
    throw new CommerceError('not_found', 'that flight route is not usable');
  }
  if (!isoDate(date) || !Number.isInteger(adults) || adults < 1 || adults > 9) {
    throw new CommerceError('not_found', 'that flight route is not usable');
  }
  return { origin, destination, date, adults };
}

function missingRoute(input: SearchInput): AskedField[] {
  const missing: AskedField[] = [];
  if (!input.origin?.trim() || !airportOf(input.origin)) {
    missing.push({
      field: 'origin',
      ask: input.origin?.trim()
        ? `Ask which airport they are flying from. ${input.origin.trim()} is not a city or code on the list, and none is guessed.`
        : 'Ask which city or airport they are flying from. Do not assume Lagos.',
    });
  }
  if (!input.destination?.trim() || !airportOf(input.destination)) {
    missing.push({
      field: 'destination',
      ask: input.destination?.trim()
        ? `Ask which airport they are flying to. ${input.destination.trim()} is not a city or code on the list, and none is guessed.`
        : 'Ask which city or airport they are flying to.',
    });
  }
  if (!input.departureDate || !isoDate(input.departureDate)) {
    missing.push({ field: 'date', ask: 'Ask the departure date as YYYY-MM-DD.' });
  }
  if (!input.adults || !Number.isInteger(input.adults) || input.adults < 1 || input.adults > 9) {
    missing.push({ field: 'adults', ask: 'Ask how many adults are flying.' });
  }
  const origin = input.origin ? airportOf(input.origin) : null;
  const destination = input.destination ? airportOf(input.destination) : null;
  if (origin && destination && origin.code === destination.code) {
    missing.push({ field: 'destination', ask: 'Ask which city they are flying to. It cannot be the same as the origin.' });
  }
  return missing;
}

function routeOf(input: SearchInput): FlightRoute {
  const origin = airportOf(input.origin ?? '');
  const destination = airportOf(input.destination ?? '');
  if (!origin || !destination || !input.departureDate || !input.adults) {
    throw new CommerceError('invalid_input', 'the route was not complete');
  }
  return { origin: origin.code, destination: destination.code, date: input.departureDate, adults: input.adults };
}

function missingTraveler(traveler: QuoteRequest['traveler']): AskedField[] {
  if (!traveler) return [...TRAVELER_FIELDS];
  const missing: AskedField[] = [];
  if (traveler.name.trim() === '') missing.push(TRAVELER_FIELDS[0]!);
  if (!isoDate(traveler.dateOfBirth)) missing.push(TRAVELER_FIELDS[1]!);
  if (traveler.gender !== 'm' && traveler.gender !== 'f') missing.push(TRAVELER_FIELDS[2]!);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(traveler.email)) missing.push(TRAVELER_FIELDS[3]!);
  if (traveler.phone.trim().length < 7) missing.push(TRAVELER_FIELDS[4]!);
  return missing;
}

function isoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
