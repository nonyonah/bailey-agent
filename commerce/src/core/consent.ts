/**
 * The card consent: a signed, expiring token for one exact charge.
 *
 * A passkey approval of an order is consent to charge that order's total and
 * nothing else. A bare boolean handed to a vault or a merchant adapter could
 * not be verified there and could be presented again for any other amount
 * within its window. The token carries the order, its terms hash and the exact
 * total it consents to, is signed with the server's approval secret and
 * expires on its own; a vault verifies it against the amount it is about to
 * prepare, so a changed total or another order is never covered by it.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './ids.ts';
import { CARD_CONSENT_MS, type Approval } from './order.ts';
import { compareMoney, isCurrency, type Money } from './money.ts';

/** How long a freshly minted consent token may be presented to a vault. */
export const CARD_CONSENT_TTL_MS = 5 * 60_000;

export interface CardConsent {
  readonly order_id: string;
  readonly terms_hash: string;
  readonly user_ref_hash: string;
  readonly total: Money;
  readonly nonce: string;
  readonly expires_at: number;
  readonly sig: string;
}

function signature(secret: string, body: Omit<CardConsent, 'sig'>): string {
  return createHmac('sha256', secret)
    .update(`card_consent.${canonicalJson(body)}`)
    .digest('base64url');
}

/** Approval ids that never come from a passkey challenge: the vault's own record and the smoke's synthetic one. */
const NON_PASSKEY_APPROVAL_PREFIXES = ['vault_', 'smoke_'] as const;

/**
 * The consent a fresh passkey approval of this order grants, or null when the
 * order carries no real, fresh approval for its exact terms. A vault-recorded
 * approval or a synthetic one (the smoke's) is not the person's passkey and
 * never mints a consent.
 */
export function mintCardConsent(input: {
  readonly secret: string;
  readonly order: {
    readonly id: string;
    readonly termsHash: string;
    readonly userRefHash: string;
    readonly total: Money;
    readonly approval: Approval | null;
  };
  readonly now?: number;
  readonly ttlMs?: number;
}): CardConsent | null {
  const now = input.now ?? Date.now();
  const approval = input.order.approval;
  if (approval === null) return null;
  if (NON_PASSKEY_APPROVAL_PREFIXES.some((prefix) => approval.challengeId.startsWith(prefix))) return null;
  if (approval.termsHash !== input.order.termsHash) return null;
  if (input.order.userRefHash === '') return null;
  const verifiedAt = approval.verifiedAt;
  if (!Number.isFinite(verifiedAt) || verifiedAt <= 0 || verifiedAt > now + 60_000) return null;
  if (now - verifiedAt > CARD_CONSENT_MS) return null;
  const expiresAt = Math.min(verifiedAt + CARD_CONSENT_MS, now + (input.ttlMs ?? CARD_CONSENT_TTL_MS));
  if (expiresAt <= now) return null;
  // A fresh nonce for every mint: the vault spends it once, so a token that was
  // captured cannot skip verification for a second charge.
  const nonce = randomBytes(12).toString('base64url');
  const body = {
    order_id: input.order.id,
    terms_hash: input.order.termsHash,
    user_ref_hash: input.order.userRefHash,
    total: { currency: input.order.total.currency, units: input.order.total.units },
    nonce,
    expires_at: expiresAt,
  } as const;
  return { ...body, sig: signature(input.secret, body) };
}

export type ConsentVerdict =
  | { readonly ok: true; readonly consent: CardConsent }
  | { readonly ok: false; readonly reason: string };

/** Whether this token is a genuine consent for the charge it is presented with. */
export function verifyCardConsent(input: {
  readonly secret: string | undefined;
  readonly consent: unknown;
  readonly expected: {
    readonly total: Money;
    /** The order this consent is presented for; when given, another order's token is refused. */
    readonly orderId?: string;
    /** The order's current terms hash; when given, a token for earlier terms is refused. */
    readonly termsHash?: string;
    /** The person's user-ref hash; when given, another person's token is refused. */
    readonly userRefHash?: string;
    readonly now?: number;
  };
}): ConsentVerdict {
  const now = input.expected.now ?? Date.now();
  const secret = input.secret ?? '';
  if (secret.length < 32) return { ok: false, reason: 'this deployment cannot verify a card consent' };
  const raw = input.consent;
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'no card consent was presented' };
  const record = raw as Record<string, unknown>;
  const orderId = record.order_id;
  const termsHash = record.terms_hash;
  const userRefHash = record.user_ref_hash;
  const nonce = record.nonce;
  const expiresAt = record.expires_at;
  const sig = record.sig;
  const total = record.total as Record<string, unknown> | undefined;
  if (
    typeof orderId !== 'string' || orderId === ''
    || typeof termsHash !== 'string' || termsHash === ''
    || typeof userRefHash !== 'string' || userRefHash === ''
    || typeof nonce !== 'string' || nonce === ''
  ) {
    return { ok: false, reason: 'the card consent is incomplete' };
  }
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return { ok: false, reason: 'the card consent has no expiry' };
  if (typeof sig !== 'string' || sig === '') return { ok: false, reason: 'the card consent is not signed' };
  if (
    !total
    || typeof total.currency !== 'string' || !isCurrency(total.currency)
    || typeof total.units !== 'number' || !Number.isSafeInteger(total.units) || total.units <= 0
  ) {
    return { ok: false, reason: 'the card consent names no amount' };
  }
  const body = {
    order_id: orderId,
    terms_hash: termsHash,
    user_ref_hash: userRefHash,
    total: { currency: total.currency, units: total.units },
    nonce,
    expires_at: expiresAt,
  } as const;
  const wanted = signature(secret, body);
  const given = Buffer.from(sig);
  const expected = Buffer.from(wanted);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'the card consent was not made here' };
  }
  if (expiresAt <= now) return { ok: false, reason: 'the card consent has expired' };
  if (input.expected.orderId !== undefined && orderId !== input.expected.orderId) {
    return { ok: false, reason: 'the card consent is for a different order' };
  }
  if (input.expected.termsHash !== undefined && termsHash !== input.expected.termsHash) {
    return { ok: false, reason: 'the card consent is for different terms than this order now has' };
  }
  if (input.expected.userRefHash !== undefined && userRefHash !== input.expected.userRefHash) {
    return { ok: false, reason: 'the card consent is for a different person' };
  }
  if (compareMoney(body.total, input.expected.total) !== 0) {
    return { ok: false, reason: 'the card consent is for a different total than this charge' };
  }
  return { ok: true, consent: { ...body, sig } };
}
