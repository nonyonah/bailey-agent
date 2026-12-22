/**
 * Repeat-buy grants: the person's explicit permission for their agent to buy the
 * same thing again without asking each time.
 *
 * The agent asks for one; the person grants it with their passkey on a signed
 * link; every repeat order counts against it, and it ends at its expiry, when its
 * runs are spent, or when it is revoked. Nothing on the API-key side approves one.
 */
import { CommerceError } from './errors.ts';
import { formatMoney, parseMoney, type Money } from './money.ts';
import { hashTerms } from './ids.ts';
import type { RepeatGrant } from './store.ts';

/** The bounds a grant request is held to, whatever the caller asks for. */
export const GRANT_BOUNDS = {
  defaultRuns: 3,
  maxRuns: 12,
  defaultDays: 30,
  maxDays: 90,
  maxQuantity: 10,
} as const;

/** What the person is approving, in the exact words the page shows. */
export interface RepeatGrantTerms {
  readonly merchant: string;
  readonly item_id: string;
  readonly title: string;
  readonly quantity: number;
  readonly max_per_order: { readonly amount: string; readonly currency: Money['currency'] };
  readonly max_runs: number;
  readonly expires_at: string;
}

export function grantTerms(grant: {
  merchant: string;
  itemId: string;
  title: string;
  quantity: number;
  maxPerOrderUnits: number;
  currency: string;
  maxRuns: number;
  expiresAt: number;
}): RepeatGrantTerms {
  const currency = grant.currency as Money['currency'];
  return {
    merchant: grant.merchant,
    item_id: grant.itemId,
    title: grant.title,
    quantity: grant.quantity,
    max_per_order: { amount: formatMoney({ currency, units: grant.maxPerOrderUnits }), currency },
    max_runs: grant.maxRuns,
    expires_at: new Date(grant.expiresAt).toISOString(),
  };
}

/** The hash the passkey approval is bound to: the terms as the person saw them. */
export function grantTermsHash(terms: RepeatGrantTerms): string {
  return hashTerms(terms);
}

/** The challenge subject a grant approval is minted for. */
export function grantSubject(grant: { id: string; termsHash: string }): string {
  return `grant:${grant.id}:${grant.termsHash}`;
}

/** One grant as the API answers it, with what is left of it said plainly. */
export function grantView(grant: RepeatGrant, now = Date.now()): Record<string, unknown> {
  const currency = grant.currency as Money['currency'];
  const spent = grant.runsUsed >= grant.maxRuns;
  const expired = grant.expiresAt <= now;
  const status = grant.status === 'active' && (spent || expired) ? 'ended' : grant.status;
  const perOrder = `${formatMoney({ currency, units: grant.maxPerOrderUnits })} ${currency}`;
  const until = new Date(grant.expiresAt).toISOString().slice(0, 10);
  const why = grant.status === 'revoked'
    ? 'revoked by the person'
    : spent
      ? 'all its orders are used'
      : expired
        ? 'it has expired'
        : null;
  return {
    grant_id: grant.id,
    status,
    merchant: grant.merchant,
    item_id: grant.itemId,
    title: grant.title,
    quantity: grant.quantity,
    max_per_order: { amount: formatMoney({ currency, units: grant.maxPerOrderUnits }), currency },
    max_runs: grant.maxRuns,
    runs_used: grant.runsUsed,
    runs_left: Math.max(0, grant.maxRuns - grant.runsUsed),
    expires_at: new Date(grant.expiresAt).toISOString(),
    approved_at: grant.approvedAt === null ? null : new Date(grant.approvedAt).toISOString(),
    summary: `Repeat buys of ${grant.title} at ${grant.merchant}: up to ${perOrder} per order, ${grant.maxRuns} order${grant.maxRuns === 1 ? '' : 's'}, until ${until}${why === null ? '' : ` (${why})`}.`,
  };
}

/** A grant request, read and bounded before anything is stored. */
export function readGrantRequest(body: Record<string, unknown>): {
  merchant: string;
  itemId: string;
  title: string;
  quantity: number;
  maxPerOrder: Money;
  maxRuns: number;
  expiresInDays: number;
} {
  const merchant = typeof body.merchant === 'string' ? body.merchant.trim() : '';
  if (merchant === '') throw new CommerceError('invalid_input', 'merchant is required: the shop the repeat buy is at');
  const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
  if (itemId === '') throw new CommerceError('invalid_input', 'item_id is required: the item the person is letting the agent buy again');
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > GRANT_BOUNDS.maxQuantity) {
    throw new CommerceError('invalid_input', `quantity must be a whole number from 1 to ${GRANT_BOUNDS.maxQuantity}`);
  }
  const maxRaw = body.max_per_order as Record<string, unknown> | undefined;
  if (!maxRaw || typeof maxRaw.amount !== 'string' || typeof maxRaw.currency !== 'string') {
    throw new CommerceError('invalid_input', 'max_per_order { amount, currency } is required: the most one repeat order may cost');
  }
  const maxPerOrder = parseMoney(maxRaw.amount, maxRaw.currency as Money['currency']);
  const maxRuns = body.max_runs === undefined ? GRANT_BOUNDS.defaultRuns : body.max_runs;
  if (typeof maxRuns !== 'number' || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > GRANT_BOUNDS.maxRuns) {
    throw new CommerceError('invalid_input', `max_runs must be a whole number from 1 to ${GRANT_BOUNDS.maxRuns}`);
  }
  const days = body.expires_in_days === undefined ? GRANT_BOUNDS.defaultDays : body.expires_in_days;
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 1 || days > GRANT_BOUNDS.maxDays) {
    throw new CommerceError('invalid_input', `expires_in_days must be from 1 to ${GRANT_BOUNDS.maxDays}`);
  }
  const title = typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim().slice(0, 160) : itemId;
  return { merchant, itemId, title, quantity, maxPerOrder, maxRuns, expiresInDays: Math.round(days) };
}
