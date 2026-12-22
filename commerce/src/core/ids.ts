/** Opaque identifiers and the salted consumer hash. No raw user reference is stored. */
import { createHash, createHmac, randomUUID } from 'node:crypto';

const PREFIXES = ['dev', 'itm', 'qte', 'ord', 'apt', 'ses', 'evt', 'mer', 'stk', 'pln', 'att', 'xfr', 'rgr'] as const;
export type IdPrefix = (typeof PREFIXES)[number];

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

export function isId(prefix: IdPrefix, value: unknown): value is string {
  return typeof value === 'string' && new RegExp(`^${prefix}_[0-9a-f]{24}$`).test(value);
}

/** Stable hash of a caller's opaque user reference, keyed by a server-side salt. */
export function hashUserRef(userRef: string, salt: string): string {
  if (typeof userRef !== 'string' || userRef.length === 0 || userRef.length > 200) {
    throw new RangeError('user_ref must be 1 to 200 characters');
  }
  if (typeof salt !== 'string' || salt.length < 32) {
    throw new RangeError('user_ref salt must be at least 32 characters');
  }
  return `u_${createHmac('sha256', salt).update(userRef).digest('base64url').slice(0, 22)}`;
}

/** Hash of the immutable terms an approval is bound to. */
export function hashTerms(terms: unknown): string {
  return createHash('sha256').update(canonicalJson(terms)).digest('base64url');
}

/** Deterministic JSON: sorted keys, no whitespace, no undefined. */
export function canonicalJson(value: unknown): string {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .filter((key) => record[key] !== undefined)
          .map((key) => [key, walk(record[key])]),
      );
    }
    return node;
  };
  return JSON.stringify(walk(value));
}
