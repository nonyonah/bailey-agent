/**
 * The signed link behind a person's limits page, and nothing else.
 *
 * The page itself is the React app (frontend/), which asks this API for the
 * numbers and posts them back. What lives here is the part only the server can
 * do: mint a URL that proves which person it names, and check one that arrives.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A month, so a link sent in a chat still works when the person gets to it.
 *
 * These links only let a person move their own sliders, and the cost of one that
 * has run out is a dead end in a conversation, so they are long-lived.
 */
export const LIMITS_TTL_SECONDS = 30 * 24 * 60 * 60;

/** The salted hash orders and wallets already use, never the person's own text. */
const HASH = /^u_[A-Za-z0-9_-]{22}$/;

function signature(secret: string, userRefHash: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`limits.${userRefHash}.${expiresAt}`).digest('hex').slice(0, 40);
}

/** The link a person opens to move their own sliders. */
export function limitsLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? LIMITS_TTL_SECONDS);
  const sig = signature(input.secret, input.userRefHash, expiresAt);
  const origin = input.origin.replace(/\/$/, '');
  return {
    url: `${origin}/limits?u=${input.userRefHash}&until=${expiresAt}&sig=${sig}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

/** Whether a link was minted here and has not run out. */
export function readLimitsLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = signature(input.secret, userRefHash, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash };
}

/** The page where a person sees the card they stored and sets what it may spend. */
function vaultSignature(secret: string, userRefHash: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`vault.${userRefHash}.${expiresAt}`).digest('hex').slice(0, 40);
}

export function vaultPageLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? LIMITS_TTL_SECONDS);
  const sig = vaultSignature(input.secret, input.userRefHash, expiresAt);
  const origin = input.origin.replace(/\/$/, '');
  return {
    url: `${origin}/vault?u=${input.userRefHash}&until=${expiresAt}&sig=${sig}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readVaultPageLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = vaultSignature(input.secret, userRefHash, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash };
}

/** The page that runs the passkey ceremony for one exact transfer. */
const APPROVE_TTL_SECONDS = 15 * 60;

function approveSignature(secret: string, userRefHash: string, expiresAt: number, subject: string): string {
  return createHmac('sha256', secret)
    .update(`approve.${userRefHash}.${expiresAt}.${subject}`)
    .digest('hex')
    .slice(0, 40);
}

export function approveLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  terms: { chain: string; asset: string; to: string; amount: string };
  now?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + APPROVE_TTL_SECONDS;
  const subject = termsDigest(input.terms);
  const sig = approveSignature(input.secret, input.userRefHash, expiresAt, subject);
  const query = new URLSearchParams({
    u: input.userRefHash,
    until: String(expiresAt),
    sig,
    chain: input.terms.chain,
    asset: input.terms.asset,
    to: input.terms.to,
    amount: input.terms.amount,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/approve?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

/**
 * The placeholder terms a passkey link is signed over: it names nothing of
 * anybody's. Only this link may replace a passkey — a transfer approval link
 * signed over real terms can never be turned into a passkey replacement.
 */
export const PASSKEY_LINK_TERMS = { chain: 'base', asset: 'usdc', to: `0x${'0'.repeat(40)}`, amount: '0.00' } as const;

/** Whether an approval link is the passkey management link, not a payment link. */
export function isPasskeyLinkTerms(terms: { chain: string; asset: string; to: string; amount: string }): boolean {
  return termsDigest(terms) === termsDigest(PASSKEY_LINK_TERMS);
}

/**
 * A link where the person creates their passkey, before any transfer exists.
 *
 * The ceremony needs a signed link to prove who it is for, and it needs terms only
 * because the approval page does; enrolment itself ignores them. So this mints a
 * link over a placeholder that names nothing of anybody's — the person's own
 * transfers are signed separately, one each.
 */
export function passkeyLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? LIMITS_TTL_SECONDS);
  const terms = { ...PASSKEY_LINK_TERMS };
  const sig = approveSignature(input.secret, input.userRefHash, expiresAt, termsDigest(terms));
  const query = new URLSearchParams({
    u: input.userRefHash,
    until: String(expiresAt),
    sig,
    ...terms,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/passkey?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

/**
 * The page where a person grants their agent permission to repeat one purchase.
 *
 * The link names the person and the grant request, nothing more; the grant's own
 * terms are read from the API and the passkey approval is bound to their hash.
 */
const GRANT_TTL_SECONDS = 24 * 60 * 60;

function grantSignature(secret: string, userRefHash: string, expiresAt: number, grantId: string): string {
  return createHmac('sha256', secret)
    .update(`grant.${userRefHash}.${expiresAt}.${grantId}`)
    .digest('hex')
    .slice(0, 40);
}

export function grantLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  grantId: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? GRANT_TTL_SECONDS);
  const sig = grantSignature(input.secret, input.userRefHash, expiresAt, input.grantId);
  const query = new URLSearchParams({
    grant: input.grantId,
    u: input.userRefHash,
    until: String(expiresAt),
    sig,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/approve?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readGrantLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  grantId: string | null;
  now?: number;
}): { ok: true; userRefHash: string; grantId: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const grantId = String(input.grantId ?? '');
  if (!/^rgr_[0-9a-f]{24}$/.test(grantId)) return { ok: false, reason: 'This link is missing which grant it approves.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = grantSignature(input.secret, userRefHash, expiresAt, grantId);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash, grantId };
}

/** The digest the link is signed over, so a page cannot be shown other terms. */
export function termsDigest(terms: { chain: string; asset: string; to: string; amount: string }): string {
  const to = terms.chain === 'base' ? terms.to.toLowerCase() : terms.to;
  return createHash('sha256')
    .update(JSON.stringify({ chain: terms.chain, asset: terms.asset, to, amount: terms.amount }))
    .digest('hex');
}

export function readApproveLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  terms: { chain: string; asset: string; to: string; amount: string };
  now?: number;
}): { ok: true; userRefHash: string; expiresAt: number } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = approveSignature(input.secret, userRefHash, expiresAt, termsDigest(input.terms));
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here, or the transfer changed since it was made.' };
  }
  return { ok: true, userRefHash, expiresAt };
}

/**
 * The page where a person saves a card in the Crossmint vault.
 *
 * The link names the person by hash and expires; it is the only credential the
 * page needs, so the browser never holds an API key or a Crossmint user token
 * minted for somebody else. The token itself is handed out only to whoever
 * presents this signed link.
 */
const CROSSMINT_CARD_TTL_SECONDS = 24 * 60 * 60;

function crossmintCardSignature(secret: string, userRefHash: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`crossmint-card.${userRefHash}.${expiresAt}`).digest('hex').slice(0, 40);
}

export function crossmintCardLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? CROSSMINT_CARD_TTL_SECONDS);
  const sig = crossmintCardSignature(input.secret, input.userRefHash, expiresAt);
  const query = new URLSearchParams({ u: input.userRefHash, until: String(expiresAt), sig });
  return {
    url: `${input.origin.replace(/\/$/, '')}/crossmint/card?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readCrossmintCardLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = crossmintCardSignature(input.secret, userRefHash, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash };
}

/**
 * The page where a person approves one Crossmint card allowance (an order intent).
 *
 * The link is bound to the person and to that one intent, so it cannot be used
 * to read or approve a different payment.
 */
const CROSSMINT_VERIFY_TTL_SECONDS = 30 * 60;

function crossmintVerifySignature(secret: string, userRefHash: string, orderIntentId: string, expiresAt: number): string {
  return createHmac('sha256', secret)
    .update(`crossmint-verify.${userRefHash}.${orderIntentId}.${expiresAt}`)
    .digest('hex')
    .slice(0, 40);
}

export function crossmintVerifyLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  orderIntentId: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? CROSSMINT_VERIFY_TTL_SECONDS);
  const sig = crossmintVerifySignature(input.secret, input.userRefHash, input.orderIntentId, expiresAt);
  const query = new URLSearchParams({
    u: input.userRefHash,
    intent: input.orderIntentId,
    until: String(expiresAt),
    sig,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/crossmint/verify?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readCrossmintVerifyLink(input: {
  secret: string;
  userRefHash: string | null;
  orderIntentId: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string; orderIntentId: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const orderIntentId = String(input.orderIntentId ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderIntentId)) return { ok: false, reason: 'This link is missing which payment it approves.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = crossmintVerifySignature(input.secret, userRefHash, orderIntentId, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash, orderIntentId };
}

/**
 * The page where a person enters the one-time code a store's bank sent for a
 * card payment already submitted.
 *
 * The code goes from the person into Crossmint's own protected field and never
 * through this server: the page only answers the open checkout question with
 * the reference Crossmint gives it. The link names the person, the order and
 * the one question, so it cannot answer anything else.
 */
const CROSSMINT_CODE_TTL_SECONDS = 20 * 60;

function crossmintCodeSignature(secret: string, userRefHash: string, orderId: string, requestId: string, expiresAt: number): string {
  return createHmac('sha256', secret)
    .update(`crossmint-code.${userRefHash}.${orderId}.${requestId}.${expiresAt}`)
    .digest('hex')
    .slice(0, 40);
}

export function crossmintCodeLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  orderId: string;
  requestId: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? CROSSMINT_CODE_TTL_SECONDS);
  const sig = crossmintCodeSignature(input.secret, input.userRefHash, input.orderId, input.requestId, expiresAt);
  const query = new URLSearchParams({
    u: input.userRefHash,
    order: input.orderId,
    request: input.requestId,
    until: String(expiresAt),
    sig,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/crossmint/code?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readCrossmintCodeLink(input: {
  secret: string;
  userRefHash: string | null;
  orderId: string | null;
  requestId: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string; orderId: string; requestId: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const orderId = String(input.orderId ?? '');
  if (!/^ord_[0-9a-f]{24}$/.test(orderId)) return { ok: false, reason: 'This link is missing which order it is for.' };
  const requestId = String(input.requestId ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) return { ok: false, reason: 'This link is missing which question it answers.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = crossmintCodeSignature(input.secret, userRefHash, orderId, requestId, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash, orderId, requestId };
}

/**
 * The page where a person approves one order with their passkey before a card
 * is charged for it.
 *
 * The link is bound to the person, to that one order and to the order's exact
 * terms, so an approval cannot be replayed for a different order or after the
 * price changed.
 */
const ORDER_APPROVE_TTL_SECONDS = 24 * 60 * 60;

function orderApproveSignature(secret: string, userRefHash: string, expiresAt: number, orderId: string, termsHash: string): string {
  return createHmac('sha256', secret)
    .update(`order.${userRefHash}.${expiresAt}.${orderId}.${termsHash}`)
    .digest('hex')
    .slice(0, 40);
}

export function orderApproveLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  orderId: string;
  termsHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? ORDER_APPROVE_TTL_SECONDS);
  const sig = orderApproveSignature(input.secret, input.userRefHash, expiresAt, input.orderId, input.termsHash);
  const query = new URLSearchParams({
    order: input.orderId,
    u: input.userRefHash,
    until: String(expiresAt),
    sig,
  });
  return {
    url: `${input.origin.replace(/\/$/, '')}/approve?${query.toString()}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

export function readOrderApproveLink(input: {
  secret: string;
  userRefHash: string | null;
  orderId: string | null;
  until: string | null;
  sig: string | null;
  termsHash: string;
  now?: number;
}): { ok: true; userRefHash: string; orderId: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const orderId = String(input.orderId ?? '');
  if (!/^ord_[0-9a-f]{24}$/.test(orderId)) return { ok: false, reason: 'This link is missing which order it approves.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = orderApproveSignature(input.secret, userRefHash, expiresAt, orderId, input.termsHash);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here, or the order changed since it was made.' };
  }
  return { ok: true, userRefHash, orderId };
}
