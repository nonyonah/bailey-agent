/**
 * The user JWT Crossmint accepts for Agent Cards and Agent Checkouts.
 *
 * Crossmint does not hold our users: it trusts a JWT we sign (custom JWT auth),
 * verified against a JWKS endpoint we publish. The token names the user in `sub`
 * — the same user-ref hash we file orders under — and lives ten minutes, so a
 * leaked token is worth little and a user who should stop spending loses the
 * ability within one token lifetime.
 */
import { createPrivateKey, createPublicKey, createSign, type JsonWebKey } from 'node:crypto';
import { CommerceError } from '../core/errors.ts';
import { normalizeKey } from './privysolana.ts';

/** The audience Crossmint requires on every user token. */
export const CROSSMINT_AUDIENCE = 'crossmint.com';

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export interface CrossmintJwtInput {
  /** The Crossmint project id, which is the token's issuer. */
  readonly projectId: string;
  /** The RSA private key (PKCS#8 PEM or base64) whose public half the JWKS publishes. */
  readonly privateKey: string;
  /** Our stable id for the person, which becomes `sub`. */
  readonly userId: string;
  /** The key id the JWKS lists, when the key is rotated. */
  readonly kid?: string;
  readonly ttlSeconds?: number;
  readonly now?: number;
}

/** Sign the RS256 token Crossmint verifies against our JWKS. */
export function signCrossmintJwt(input: CrossmintJwtInput): string {
  const projectId = String(input.projectId ?? '').trim();
  const userId = String(input.userId ?? '').trim();
  if (projectId === '') throw new CommerceError('invalid_input', 'a Crossmint project id is required to sign a user token');
  if (userId === '') throw new CommerceError('invalid_input', 'a user id is required to sign a Crossmint token');
  const at = Math.floor((input.now ?? Date.now()) / 1000);
  const ttl = Math.max(60, Math.trunc(input.ttlSeconds ?? 600));
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(input.kid ? { kid: input.kid } : {}) }));
  const payload = base64url(
    JSON.stringify({ iss: projectId, sub: userId, aud: CROSSMINT_AUDIENCE, iat: at, exp: at + ttl }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(normalizeKey(input.privateKey));
  return `${header}.${payload}.${base64url(signature)}`;
}

/** The public half of the signing key, as the JWKS document Crossmint fetches. */
export function crossmintJwks(privateKey: string, kid?: string): { keys: JsonWebKey[] } {
  const key = createPublicKey(createPrivateKey(normalizeKey(privateKey)));
  const jwk = key.export({ format: 'jwk' }) as JsonWebKey;
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    throw new CommerceError('invalid_input', 'the Crossmint signing key must be an RSA key');
  }
  return { keys: [{ kty: 'RSA', n: jwk.n, e: jwk.e, ...(kid ? { kid } : {}), alg: 'RS256', use: 'sig' }] };
}
