/**
 * Airports we will name without guessing.
 *
 * A city that is not in this list is a question, not a code we invent.
 * A three-letter code the person already said is used as they said it.
 */

export interface Airport {
  readonly code: string;
  readonly city: string;
}

const KNOWN: readonly Airport[] = [
  { code: 'LOS', city: 'Lagos' },
  { code: 'ABV', city: 'Abuja' },
  { code: 'ENU', city: 'Enugu' },
  { code: 'PHC', city: 'Port Harcourt' },
  { code: 'KAN', city: 'Kano' },
  { code: 'QOW', city: 'Owerri' },
  { code: 'CBQ', city: 'Calabar' },
  { code: 'ABB', city: 'Asaba' },
  { code: 'KAD', city: 'Kaduna' },
];

export function airportOf(value: string): Airport | null {
  const text = value.trim();
  if (text === '') return null;
  if (/^[A-Za-z]{3}$/.test(text)) {
    const code = text.toUpperCase();
    return KNOWN.find((airport) => airport.code === code) ?? { code, city: code };
  }
  const folded = text.toLowerCase();
  return KNOWN.find((airport) => airport.city.toLowerCase() === folded) ?? null;
}
