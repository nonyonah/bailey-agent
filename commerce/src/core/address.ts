/**
 * A delivery address, in the shape a checkout asks for.
 *
 * The names are the ones a person types and the ones every checkout already
 * reads: street, city, region, postal code and a two-letter country. v1 keeps no
 * address book, so an address arrives with the request that needs it and leaves
 * with the answer; nothing here stores one.
 */
import { CommerceError } from './errors.ts';

export interface DeliveryAddress {
  readonly name: string;
  /** E.164, as typed except for the spaces and dashes. */
  readonly phone: string;
  readonly street: string;
  readonly city: string;
  /** State, province or region. */
  readonly state: string;
  /** ISO 3166-1 alpha-2, in capitals. Nigeria unless the caller says otherwise. */
  readonly country: string;
  readonly postalCode?: string;
  /** Apartment, suite, floor: what the street line does not hold. */
  readonly extended?: string;
  readonly email?: string;
}

const LIMITS = { name: 200, address: 200, region: 120, postal: 32, email: 254 } as const;

function text(input: Record<string, unknown>, field: string, max: number, label: string): string {
  const value = input[field];
  if (typeof value !== 'string') throw new CommerceError('invalid_input', `an address needs ${label}`);
  const trimmed = value.trim();
  if (trimmed === '') throw new CommerceError('invalid_input', `an address needs ${label}`);
  if (trimmed.length > max) throw new CommerceError('invalid_input', `${label} is too long`);
  return trimmed;
}

function optional(input: Record<string, unknown>, field: string, max: number, label: string): string | undefined {
  const value = input[field];
  if (value === undefined || value === null) return undefined;
  return text(input, field, max, label);
}

/**
 * Read an address from a request body. Everything a checkout fills in is
 * required except the postal code, the second street line and the email, which
 * some countries and some stores do not ask for at all.
 */
export function readDeliveryAddress(input: unknown): DeliveryAddress {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CommerceError('invalid_input', 'an address is an object with a name, phone, street, city and state');
  }
  const body = input as Record<string, unknown>;
  const rawPhone = text(body, 'phone', LIMITS.region, 'a phone number');
  const phone = rawPhone.replaceAll(' ', '').replaceAll('-', '');
  if (!/^\+\d{8,15}$/.test(phone)) {
    throw new CommerceError('invalid_input', 'a phone number needs a country code, such as +2348012345678');
  }
  const rawCountry = typeof body.country === 'string' && body.country.trim() !== '' ? body.country.trim().toUpperCase() : 'NG';
  if (!/^[A-Z]{2}$/.test(rawCountry)) {
    throw new CommerceError('invalid_input', 'a country is a two-letter code, such as NG or US');
  }
  const email = optional(body, 'email', LIMITS.email, 'an email');
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new CommerceError('invalid_input', `${email} is not an email address`);
  }
  const postalCode = optional(body, 'postal_code', LIMITS.postal, 'a postal code');
  const extended = optional(body, 'extended', LIMITS.address, 'a second street line');
  return {
    name: text(body, 'name', LIMITS.name, 'the name to deliver to'),
    phone,
    street: text(body, 'street', LIMITS.address, 'a street address'),
    city: text(body, 'city', LIMITS.region, 'a city'),
    state: text(body, 'state', LIMITS.region, 'a state'),
    country: rawCountry,
    ...(postalCode !== undefined ? { postalCode } : {}),
    ...(extended !== undefined ? { extended } : {}),
    ...(email !== undefined ? { email } : {}),
  };
}
