/**
 * The edge refuses card data outright.
 *
 * A card number reaches a checkout only from the vault, typed into the page by
 * code. Nothing that arrives over HTTP may carry one — not a form field, not a
 * note, not a nested object a caller invented. The refusal exists so a future
 * route cannot quietly start accepting a PAN because a person pasted one.
 */
import { CommerceError } from './errors.ts';

/** Field names that mean card data wherever they appear. */
const CARD_KEY = /^(card|card_?number|cardnumber|pan|cvv|cvc|security_?code|expir(y|ation)|exp_?month|exp_?year)$/i;
/** A card number: 12 to 19 digits, optionally spaced or dashed, that passes Luhn. */
const CARD_SHAPED = /^\d{12,19}$/;
/**
 * Field names that mean an identifier. A store's variant id is a long number that
 * sometimes passes Luhn by chance (`45490349506857` does), and refusing it would
 * make a real shop unbuyable. An id is not a card: it is never typed into a
 * payment form, and a PAN sent under one of these names reaches nothing.
 */
const ID_KEY = /^(id|variant_?id|item_?id|product_?id|order_?id|sku)$/i;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = Number(digits[index]);
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum > 0 && sum % 10 === 0;
}

function looksLikeCard(value: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  return CARD_SHAPED.test(digits) && luhn(digits);
}

function walk(value: unknown, path: string, key?: string): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (!(key && ID_KEY.test(key)) && looksLikeCard(value)) {
      throw new CommerceError('invalid_input', 'card data is never accepted over the API; the vault injects it into the page', {
        at: path,
      });
    }
    return;
  }
  if (typeof value === 'number') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walk(entry, `${path}[${index}]`, key));
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    // A value under a card-shaped key is card data itself; an object under one is
    // walked, so the refusal names the field inside it rather than the container.
    if (CARD_KEY.test(key) && child !== null && child !== undefined && typeof child !== 'object') {
      if (typeof child !== 'string' || child.trim() !== '') {
        throw new CommerceError('invalid_input', 'card data is never accepted over the API; the vault injects it into the page', {
          at: here,
        });
      }
    }
    walk(child, here, key);
  }
}

/** Throws when anything in the body is card data, naming where it was. */
export function assertNoCardData(body: unknown): void {
  walk(body, '');
}
