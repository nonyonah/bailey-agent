/**
 * Who is calling the remote MCP endpoint. claude.ai and any other OAuth client
 * sign the person in through Clerk, and Clerk's access token is the only thing
 * this file trusts: it is verified against Clerk's published keys, its issuer and
 * its audience, and the subject in it becomes the person's Bailey identity.
 *
 * Nothing here reads a password, creates a session or trusts a header the client
 * could have written itself.
 */
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { CommerceError } from '../core/errors.ts';

export interface ClerkConfig {
  /** The Clerk instance, such as https://example.clerk.accounts.dev. */
  readonly issuer: string;
  /** The MCP endpoint URL Clrek stamps into `aud`; verified when set. */
  readonly audience?: string;
  /** Overridden for a Clerk production instance with a custom domain. */
  readonly jwksUrl?: string;
}

export interface VerifiedCaller {
  /** Clerk's user id, stable for the life of the account. */
  readonly subject: string;
  /** The reference this person's plans, buys and portfolio are filed under. */
  readonly userRef: string;
  readonly claims: JWTPayload;
}

const JWKS_CACHE_MS = 10 * 60 * 1000;

interface CachedKeys {
  readonly keys: ReturnType<typeof createRemoteJWKSet>;
  readonly at: number;
}

/**
 * Clerk publishes its keys per instance; the set is cached for ten minutes so a
 * connector's every request does not refetch it, and rotated when that lapses.
 */
export class ClerkVerifier {
  readonly #config: ClerkConfig;
  readonly #now: () => number;
  #cached: CachedKeys | null = null;

  constructor(config: ClerkConfig, now: () => number = Date.now) {
    this.#config = config;
    this.#now = now;
  }

  get issuer(): string {
    return this.#config.issuer.replace(/\/$/, '');
  }

  get audience(): string | null {
    return this.#config.audience ?? null;
  }

  #keys(): ReturnType<typeof createRemoteJWKSet> {
    const now = this.#now();
    if (this.#cached && now - this.#cached.at < JWKS_CACHE_MS) return this.#cached.keys;
    const url = this.#config.jwksUrl ?? `${this.issuer}/.well-known/jwks.json`;
    const keys = createRemoteJWKSet(new URL(url));
    this.#cached = { keys, at: now };
    return keys;
  }

  async verify(token: string): Promise<VerifiedCaller> {
    if (!token || token.split('.').length !== 3) {
      throw new CommerceError('unauthorized', 'a signed-in Clerk access token is required');
    }
    let claims: JWTPayload;
    try {
      const verified = await jwtVerify(token, this.#keys(), {
        issuer: this.issuer,
        ...(this.#config.audience ? { audience: this.#config.audience } : {}),
      });
      claims = verified.payload;
    } catch (error) {
      const reason = (error as { code?: string }).code === 'ERR_JWT_EXPIRED'
        ? 'your sign-in expired; sign in again'
        : 'the access token was not accepted';
      throw new CommerceError('unauthorized', reason);
    }
    const subject = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    if (!subject) throw new CommerceError('unauthorized', 'the access token names no person');
    return { subject, userRef: `clerk:${subject}`, claims };
  }
}

/** The metadata document RFC 9728 asks for, so a client can find Clerk to sign in with. */
export function protectedResourceMetadata(input: {
  readonly resource: string;
  readonly authorizationServer: string;
  readonly scopes?: readonly string[];
}): Record<string, unknown> {
  return {
    resource: input.resource,
    authorization_servers: [input.authorizationServer.replace(/\/$/, '')],
    bearer_methods_supported: ['header'],
    scopes_supported: [...(input.scopes ?? ['openid', 'profile', 'email'])],
    resource_name: 'Bailey commerce',
    resource_documentation: 'https://github.com/nonyonah/bailey-agent/blob/main/docs/stocks/STOCKS_DCA.md',
  };
}

/** The 401 a client needs to start the sign-in dance instead of giving up. */
export function unauthorizedResponse(input: { resourceMetadataUrl: string; message: string }): Response {
  return new Response(JSON.stringify({ error: 'unauthorized', message: input.message }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer resource_metadata="${input.resourceMetadataUrl}"`,
    },
  });
}
