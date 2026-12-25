/**
 * Flights, hotels and the rest of travel are opencommerce until a Wakanow API
 * key arrives. Booking.com is not used. A named shop still wins: "chowdeck"
 * means Chowdeck.
 */

const NAMED_SHOPS = new Set(['chowdeck', 'supermart', 'jumia', 'konga', 'cinema']);

const FLIGHT_ALIASES = new Set(['flights', 'flight', 'wakanow', 'travu']);
const HOTEL_ALIASES = new Set(['hotels', 'hotel', 'booking', 'booking.com']);

const FLIGHT_QUERY = /\b(flights?|airfare|airlines?|wakanow|air peace|ibom air)\b/i;
const HOTEL_QUERY = /\b(hotels?|hostel|lodging|accommodation|booking\.com)\b/i;

export const FLIGHT_NOTE =
  'These choices are from opencommerce, not a Wakanow page. Show the price it stated and ask which one. A seat needs the traveler they name: name, date of birth, gender, email and phone. Do not invent any of those. The only link you send is the Agentcard approval link when they are ready to pay.';

export const HOTEL_NOTE =
  'These rooms are from opencommerce, not a Booking.com page and not a link. Show the rate it stated and ask which one. A room needs the city, check-in, check-out and guests they named, then their name, email and phone. Do not invent any of those. The only link you send is the Agentcard approval link when they are ready to pay.';

function namedShop(asked: string): boolean {
  return NAMED_SHOPS.has(asked.trim().toLowerCase());
}

export function isFlightSearch(
  asked: string,
  query: string,
  extra: { origin?: string; destination?: string } = {},
): boolean {
  const name = asked.trim().toLowerCase();
  if (namedShop(name) || HOTEL_ALIASES.has(name)) return false;
  if (FLIGHT_ALIASES.has(name)) return true;
  if (name !== '' && name !== 'opencommerce') return false;
  if (HOTEL_QUERY.test(query) && !FLIGHT_QUERY.test(query)) return false;
  if (FLIGHT_QUERY.test(query)) return true;
  return Boolean(extra.origin?.trim() && extra.destination?.trim());
}

export function isHotelSearch(asked: string, query: string): boolean {
  const name = asked.trim().toLowerCase();
  if (namedShop(name) || FLIGHT_ALIASES.has(name)) return false;
  if (HOTEL_ALIASES.has(name)) return true;
  if (name !== '' && name !== 'opencommerce' && name !== 'booking') return false;
  if (FLIGHT_QUERY.test(query) && !HOTEL_QUERY.test(query)) return false;
  return HOTEL_QUERY.test(query);
}

/**
 * Facts the person already gave, folded into the sentence opencommerce shops with.
 * A field already in the query is not repeated, and a missing field is not invented.
 */
export function travelAsk(input: {
  query: string;
  origin?: string;
  destination?: string;
  departureDate?: string;
  adults?: number;
  city?: string;
  checkIn?: string;
  checkOut?: string;
}): string {
  const query = input.query.trim();
  const has = (value: string) => query.toLowerCase().includes(value.trim().toLowerCase());
  const extra: string[] = [];
  if (input.origin && !has(input.origin)) extra.push(`from ${input.origin.trim()}`);
  if (input.destination && !has(input.destination)) extra.push(`to ${input.destination.trim()}`);
  if (input.departureDate && !has(input.departureDate)) extra.push(`on ${input.departureDate.trim()}`);
  if (input.checkIn && !has(input.checkIn)) extra.push(`check-in ${input.checkIn.trim()}`);
  if (input.checkOut && !has(input.checkOut)) extra.push(`check-out ${input.checkOut.trim()}`);
  if (input.city && !has(input.city)) extra.push(`in ${input.city.trim()}`);
  if (input.adults !== undefined && Number.isFinite(input.adults) && !/\badults?\b/i.test(query) && !/\bguests?\b/i.test(query)) {
    const count = Math.trunc(input.adults);
    if (count >= 1) extra.push(`${count} adult${count === 1 ? '' : 's'}`);
  }
  return [query, ...extra].join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}
