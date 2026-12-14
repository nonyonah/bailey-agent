/** Errors carry a stable code and an HTTP status so the API never invents one. */

export type ErrorCode =
  | 'invalid_input'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'quote_expired'
  | 'approval_required'
  | 'approval_changed'
  | 'spend_cap'
  | 'merchant_unsupported'
  | 'merchant_blocked'
  | 'store_unavailable'
  | 'rate_limited'
  | 'rail_unavailable'
  | 'payment_failed'
  | 'outcome_unknown'
  | 'internal';

const STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  quote_expired: 410,
  approval_required: 409,
  approval_changed: 409,
  spend_cap: 402,
  merchant_unsupported: 422,
  merchant_blocked: 403,
  store_unavailable: 503,
  rate_limited: 429,
  rail_unavailable: 503,
  payment_failed: 402,
  outcome_unknown: 202,
  internal: 500,
};

export class CommerceError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CommerceError';
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }

  toJSON() {
    return { error: this.code, message: this.message, status: this.status, ...this.details };
  }
}

export function asCommerceError(error: unknown): CommerceError {
  if (error instanceof CommerceError) return error;
  const message = error instanceof RangeError ? error.message : 'commerce service unavailable';
  return new CommerceError(error instanceof RangeError ? 'invalid_input' : 'internal', message);
}
