/**
 * A chat body must never carry a password, PIN, one-time code, card, or BVN.
 * The person types those on the sign-in link or the store's own page.
 */
import { CommerceError } from './errors.ts';

const SECRET_KEY = /^(password|passwd|pin|otp|code|one_time_code|oneTimeCode|verification_code|verificationCode|bvn|cvc|cvv|card_number|cardNumber)$/i;

export function chatSecretKeys(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  const found: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if (SECRET_KEY.test(key) && child !== undefined && child !== null && String(child).trim() !== '') {
      found.push(here);
    } else if (child && typeof child === 'object') {
      found.push(...chatSecretKeys(child, here));
    }
  }
  return found;
}

export function assertNoChatSecret(value: unknown): void {
  const keys = chatSecretKeys(value);
  if (keys.length === 0) return;
  throw new CommerceError(
    'invalid_input',
    'a password, PIN, one-time code, card or BVN never belongs in chat or in a tool call',
    { refused: keys },
  );
}
