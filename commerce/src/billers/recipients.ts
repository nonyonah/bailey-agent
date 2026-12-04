/**
 * Who a top-up goes to, checked before anyone spends.
 *
 * Airtime sent to a mistyped number cannot be recovered: the recipient's phone is the
 * account. So the number is validated and normalized here, once, and the provider is
 * never called with anything this function did not produce.
 *
 * Nigerian mobile numbers are a leading 0, then 7, 8 or 9, then 0 or 1, then eight
 * more digits. `+234` and `234` forms are the same number written the way a person
 * might paste it from a contact card.
 */
import { CommerceError } from '../core/errors.ts';
import type { BillerKind, BillerRecipient } from './types.ts';

const NG_MOBILE = /^0[789][01]\d{8}$/;
const SMARTCARD = /^\d{10,12}$/;

function digitsOf(value: string): string {
  return value.replace(/[^\d]/g, '');
}

function refuse(message: string): never {
  throw new CommerceError('invalid_input', message, { at: 'recipient' });
}

/**
 * The provider's form of a person's input: `local` is what they meant, `national` is
 * what the API wants, and both come from the same parsed number rather than from two
 * separate reads of the string.
 */
export function normalizeRecipient(kind: BillerKind, raw: string): BillerRecipient {
  if (typeof raw !== 'string' || raw.trim() === '') refuse('a recipient is required');

  if (kind === 'tv') {
    const smartcard = digitsOf(raw);
    if (!SMARTCARD.test(smartcard)) {
      refuse('a TV smartcard number is 10 to 12 digits; this one is not, and a top-up to it would be lost');
    }
    return { local: smartcard, national: smartcard, countryCode: 'NG' };
  }

  const trimmed = raw.trim();
  let national: string;
  if (trimmed.startsWith('+234')) national = digitsOf(trimmed.slice(4));
  else if (trimmed.startsWith('234')) national = digitsOf(trimmed.slice(3));
  else national = digitsOf(trimmed).replace(/^0/, '');

  const local = `0${national}`;
  if (!NG_MOBILE.test(local) || national.length !== 10) {
    refuse('a Nigerian mobile number starts 070, 080, 081, 090 or 091 and has eleven digits');
  }
  return { local, national, countryCode: 'NG' };
}
