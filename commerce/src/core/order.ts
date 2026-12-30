/**
 * The order state machine. One place decides what a status may become and who
 * may say so, so neither a model nor a stale webhook can move an order on its own.
 *
 * "Verified approval" is not "paid": a human approval only permits a rail to
 * confirm payment, and only a merchant may confirm placement.
 */

import { CommerceError } from './errors.ts';

export const ORDER_STATUSES = ['quoted', 'awaiting_user', 'paid', 'placed', 'shipped', 'failed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TERMINAL_STATUSES: readonly OrderStatus[] = ['shipped', 'failed', 'cancelled'];

export type Actor = 'human' | 'rail' | 'merchant' | 'system';
export type OrderEventType =
  | 'approval_opened'
  | 'approval_verified'
  | 'payment_confirmed'
  | 'merchant_confirmed'
  | 'shipment_confirmed'
  | 'failed'
  | 'cancelled';

export interface OrderEvent {
  readonly type: OrderEventType;
  readonly actor: Actor;
  /** Bind the event to the exact terms it was raised for. */
  readonly termsHash?: string;
}

export interface Approval {
  /** Passkey challenge that produced this consent. */
  readonly challengeId: string;
  readonly verifiedAt: number;
  readonly termsHash: string;
}

export interface Order {
  readonly id: string;
  readonly developerId: string;
  readonly merchant: string;
  readonly quoteId: string;
  readonly status: OrderStatus;
  readonly termsHash: string;
  readonly approval: Approval | null;
  /**
   * True when the person pays the merchant on the merchant's own page — a cinema
   * booking paid by bank transfer, or a card the vault fills there. The person's
   * own payment is the consent, so the merchant's page may confirm it without a
   * passkey approval of ours; the card vault still asks for its own approval
   * before it charges anything.
   */
  readonly selfPays?: boolean;
  /**
   * The merchant's own order reference, once the merchant has one. A store that
   * already holds the order (a filled cart handed to the person) has taken the
   * order itself, so its confirmation needs no approval page of ours.
   */
  readonly merchantOrderRef?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface Rule {
  readonly next: OrderStatus;
  readonly actors: readonly Actor[];
  /** A rail may not confirm a payment nobody approved. */
  readonly requiresApproval?: boolean;
}

const RULES: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  quoted: {
    approval_opened: { next: 'awaiting_user', actors: ['system'] },
    cancelled: { next: 'cancelled', actors: ['human', 'system'] },
    failed: { next: 'failed', actors: ['system'] },
  },
  awaiting_user: {
    // A merchant confirms payment just as a rail does when the money never passed
    // through us: a bank-transfer order the person paid themselves shows "paid" on
    // the store's own page, and that page is the evidence.
    payment_confirmed: { next: 'paid', actors: ['rail', 'merchant'], requiresApproval: true },
    cancelled: { next: 'cancelled', actors: ['human', 'system'] },
    failed: { next: 'failed', actors: ['rail', 'merchant', 'system'] },
  },
  paid: {
    merchant_confirmed: { next: 'placed', actors: ['merchant'] },
    failed: { next: 'failed', actors: ['merchant', 'rail', 'system'] },
  },
  placed: {
    shipment_confirmed: { next: 'shipped', actors: ['merchant'] },
    failed: { next: 'failed', actors: ['merchant', 'system'] },
  },
  shipped: {},
  failed: {},
  cancelled: {},
};

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' && (ORDER_STATUSES as readonly string[]).includes(value);
}

export function ruleFor(status: OrderStatus, type: OrderEventType): Rule | undefined {
  return RULES[status]?.[type];
}

export function canTransition(status: OrderStatus, event: OrderEvent): boolean {
  const rule = ruleFor(status, event.type);
  if (!rule) return false;
  if (!rule.actors.includes(event.actor)) return false;
  if (event.termsHash !== undefined && event.termsHash.length === 0) return false;
  return true;
}

/** Apply one event, or refuse it. The caller never picks the next status itself. */
export function transition<T extends Order>(order: T, event: OrderEvent, now = Date.now()): T {
  const rule = ruleFor(order.status, event.type);
  if (!rule) {
    throw new CommerceError('conflict', `order ${order.id} cannot record ${event.type} while ${order.status}`);
  }
  if (!rule.actors.includes(event.actor)) {
    throw new CommerceError('forbidden', `${event.actor} may not record ${event.type} on a ${order.status} order`);
  }
  if (event.termsHash !== undefined && event.termsHash !== order.termsHash) {
    throw new CommerceError('approval_changed', 'event terms do not match the order');
  }
  // A card order is approved by the vault, and a handed-off order is paid by the
  // person on the merchant's own page: neither needs an approval page of ours.
  if (rule.requiresApproval && order.selfPays !== true && (order.merchantOrderRef ?? null) === null) {
    if (!order.approval || order.approval.termsHash !== order.termsHash) {
      throw new CommerceError('approval_required', 'payment cannot be confirmed before a verified approval');
    }
  }
  return { ...order, status: rule.next, updatedAt: now } as T;
}

/**
 * Record consent without moving the status: approval alone never pays. An
 * 'approval_verified' event is not a transition, so the table above has no rule
 * for it and `canTransition` refuses it by design.
 */
export function recordApproval<T extends Order>(order: T, approval: Approval, now = Date.now()): T {
  // An approval for the order's current terms stands and is not replaced; one
  // given for earlier terms (a total the merchant changed since) is superseded
  // by the person's fresh approval of the new terms.
  if (order.approval && approvalCovers(order)) throw new CommerceError('conflict', 'order already carries an approval');
  if (order.status !== 'awaiting_user') throw new CommerceError('conflict', 'an order only takes approval while awaiting the user');
  if (approval.termsHash !== order.termsHash) throw new CommerceError('approval_changed', 'approval terms do not match the order');
  if (!Number.isFinite(approval.verifiedAt) || approval.verifiedAt <= 0) {
    throw new CommerceError('invalid_input', 'approval timestamp required');
  }
  return { ...order, approval, updatedAt: now } as T;
}

export const CUSTOMER_VISIBLE_STATUSES: readonly OrderStatus[] = ORDER_STATUSES;

/**
 * Whether an order carries an approval for its exact current terms. A card gate
 * that only asks "is there an approval" would charge under consent given for
 * different terms, so every gate asks this instead.
 */
export function approvalCovers(order: { readonly approval: Approval | null; readonly termsHash: string }): boolean {
  return order.approval !== null && order.approval.termsHash === order.termsHash;
}

/** How long a passkey approval may stand in for a card network's own consent. */
export const CARD_CONSENT_MS = 30 * 60_000;

/**
 * Whether an order carries an approval for its exact terms that is still fresh.
 * A passkey approval lets the encrypted-card rail skip the card network's own
 * verification step, so it only stands for a limited time after it was given;
 * an approval for other terms is never consent, however recent.
 */
export function approvalFresh(
  order: { readonly approval: Approval | null; readonly termsHash: string },
  now = Date.now(),
): boolean {
  if (!approvalCovers(order)) return false;
  const verifiedAt = order.approval?.verifiedAt ?? 0;
  return now - verifiedAt <= CARD_CONSENT_MS;
}
