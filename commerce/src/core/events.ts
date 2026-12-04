/**
 * Usage events. Fixed shape, salted consumer hash, and a deep refusal of any
 * field that could carry a name, contact detail, card number or session token.
 */
import { hashUserRef } from './ids.ts';
import type { Money } from './money.ts';
import { isCurrency } from './money.ts';
import { isOrderStatus, type OrderStatus } from './order.ts';

export const SOURCES = ['bailey', 'mcp', 'sdk', 'rest'] as const;
export type Source = (typeof SOURCES)[number];

export const EVENT_TYPES = ['search', 'quote', 'order_created', 'approval_opened', 'approved', 'paid', 'placed', 'failed'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const FORBIDDEN_KEYS = [
  'name',
  'fullname',
  'firstname',
  'lastname',
  'phone',
  'phonenumber',
  'email',
  'address',
  'street',
  'coordinates',
  'lat',
  'latitude',
  'lng',
  'longitude',
  'pan',
  'card',
  'cardnumber',
  'cvv',
  'cvc',
  'expiry',
  'session',
  'sessionstate',
  'cookie',
  'token',
  'authorization',
  'accountnumber',
  'accountidentifier',
  'bvn',
  'nin',
  'password',
];

export interface UsageEvent {
  readonly developer_id: string;
  readonly source: Source;
  readonly end_user_hash: string;
  readonly type: EventType;
  readonly merchant: string;
  readonly order_id: string | null;
  readonly amount: Money | null;
  readonly status: OrderStatus | null;
  readonly timestamp: string;
}

export interface UsageEventInput {
  readonly developerId: string;
  readonly source: Source;
  /** Either the caller's raw reference (hashed here) or its hash from an order. */
  readonly userRef?: string;
  readonly userRefHash?: string;
  readonly type: EventType;
  readonly merchant: string;
  readonly orderId?: string | null;
  readonly amount?: Money | null;
  readonly status?: OrderStatus | null;
}

function forbidden(value: unknown, path = ''): string | null {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      const found = forbidden(child, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const leaf = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
      if (FORBIDDEN_KEYS.includes(leaf)) return `${path}${path ? '.' : ''}${key}`;
      const found = forbidden(child, `${path}${path ? '.' : ''}${key}`);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Build one event. `userRef` is hashed here and never kept; a caller cannot
 * smuggle a personal field through because the shape is closed.
 */
const HASH = /^u_[A-Za-z0-9_-]{22}$/;

export function usageEvent(input: UsageEventInput, salt: string, now = new Date()): UsageEvent {
  if (!SOURCES.includes(input.source)) throw new RangeError('unknown source');
  if (!EVENT_TYPES.includes(input.type)) throw new RangeError('unknown event type');
  if (typeof input.developerId !== 'string' || input.developerId.length === 0) throw new RangeError('developer id required');
  if (typeof input.merchant !== 'string' || input.merchant.length === 0 || input.merchant.length > 64) {
    throw new RangeError('merchant required');
  }
  if (input.status != null && !isOrderStatus(input.status)) throw new RangeError('unknown order status');
  if (input.amount) {
    if (!isCurrency(input.amount.currency)) throw new RangeError('unknown currency');
    if (!Number.isSafeInteger(input.amount.units) || input.amount.units <= 0) throw new RangeError('amount must be positive units');
  }
  if ((input.userRef === undefined) === (input.userRefHash === undefined)) {
    throw new RangeError('pass exactly one of userRef and userRefHash');
  }
  const endUserHash = input.userRefHash ?? hashUserRef(input.userRef as string, salt);
  if (!HASH.test(endUserHash)) throw new RangeError('user reference hash is malformed');
  const event: UsageEvent = {
    developer_id: input.developerId,
    source: input.source,
    end_user_hash: endUserHash,
    type: input.type,
    merchant: input.merchant,
    order_id: input.orderId ?? null,
    amount: input.amount ?? null,
    status: input.status ?? null,
    timestamp: now.toISOString(),
  };
  const leaked = forbidden(event);
  if (leaked) throw new RangeError(`event field not allowed: ${leaked}`);
  return event;
}
