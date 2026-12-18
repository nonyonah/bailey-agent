/**
 * A person's Chowdeck connection: authorize once, then call tools as them.
 *
 * The tokens are the credential, so they are encrypted before they reach the
 * database and are only ever read back through this class. Access tokens last an
 * hour and refresh tokens rotate, so a read near expiry refreshes and stores the
 * new pair together — the old refresh token is dead the moment it is used.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { CommerceError } from '../../core/errors.ts';
import type { Store } from '../../core/store.ts';
import {
  CHOWDECK_SCOPES,
  authorizationUrl,
  discover,
  exchangeCode,
  pkce,
  refreshTokens,
  type AuthorizationServerMetadata,
  type ChowdeckEnvironment,
  type ChowdeckTokens,
} from './oauth.ts';

export const CHOWDECK_PROVIDER = 'chowdeck';

/** Refresh this long before the hour is up, so a call never races the expiry. */
const REFRESH_MARGIN_MS = 60_000;
// A chat link is opened later than a form on the same page: ten minutes expired
// under people who read the message first. The code is still one-use and the
// exchange still needs the consent that produced it.
const PENDING_TTL_MS = 30 * 60_000;

/** How long an expired link may mint itself again, before it is only a stale message. */
const RESTART_TTL_MS = 24 * 3600 * 1000;

/** Where a connection is kept: the three methods this class needs, nothing more. */
export type ConnectionStore = Pick<Store, 'saveOauthConnection' | 'oauthConnection' | 'deleteOauthConnection'>;

export interface ChowdeckConnectionOptions {
  readonly store: ConnectionStore;
  /** 32 bytes, the same key the session vault uses. */
  readonly key: Buffer;
  readonly environment: ChowdeckEnvironment;
  /** The client id: a configured client, or the URL of our metadata document. */
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

interface Pending {
  readonly userRefHash: string;
  readonly verifier: string;
  readonly expiresAt: number;
}

/** What the state itself carries, so a callback does not depend on this process. */
interface Ticket {
  readonly userRefHash: string;
  readonly verifier: string;
  readonly issuedAt: number;
}

export class ChowdeckConnections {
  readonly #options: ChowdeckConnectionOptions;
  /** Fast path and replay guard for this process; the state carries its own copy. */
  readonly #pending = new Map<string, Pending>();
  readonly #used = new Map<string, number>();
  #server: AuthorizationServerMetadata | null = null;

  constructor(options: ChowdeckConnectionOptions) {
    if (!Buffer.isBuffer(options.key) || options.key.length !== 32) throw new Error('connection key must be 32 bytes');
    this.#options = options;
  }

  get #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  get #scopes(): readonly string[] {
    return this.#options.scopes ?? CHOWDECK_SCOPES;
  }

  async #discover(): Promise<AuthorizationServerMetadata> {
    if (this.#server !== null) return this.#server;
    const { server } = await discover(this.#options.environment, this.#options.fetchImpl ?? fetch);
    this.#server = server;
    return server;
  }

  /**
   * The state, sealed rather than signed: it carries the person and their PKCE
   * verifier so a callback that lands on a restarted instance — or another
   * instance — still completes the sign-in the person already did.
   */
  #seal(ticket: Ticket): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#options.key, iv);
    const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(ticket), 'utf8')), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  #open(state: string): Ticket | null {
    try {
      const raw = Buffer.from(state, 'base64url');
      if (raw.length <= 28) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.#options.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const parsed = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as Ticket;
      if (typeof parsed.userRefHash !== 'string' || typeof parsed.verifier !== 'string' || typeof parsed.issuedAt !== 'number') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  #verify(state: string): Pending {
    const now = this.#now;
    const pending = this.#pending.get(state);
    if (pending) {
      if (pending.expiresAt <= now) throw new CommerceError('quote_expired', 'this authorization expired; start again');
      return pending;
    }
    if ((this.#used.get(state) ?? 0) > now) {
      throw new CommerceError('invalid_input', 'this authorization is unknown or already used; start again');
    }
    // The map is per process. A restart between the link and the callback must not
    // throw away a sign-in the person has already completed, so the sealed state is
    // the fallback — and a replayed code is still refused by the store itself.
    const ticket = this.#open(state);
    if (ticket === null) throw new CommerceError('invalid_input', 'this authorization is unknown or already used; start again');
    const expiresAt = ticket.issuedAt + PENDING_TTL_MS;
    if (expiresAt <= now) throw new CommerceError('quote_expired', 'this authorization expired; start again');
    return { userRefHash: ticket.userRefHash, verifier: ticket.verifier, expiresAt };
  }

  /** Spent only once the exchange succeeded, so a store that blinks is not a dead link. */
  #spend(state: string, expiresAt: number): void {
    this.#pending.delete(state);
    this.#used.set(state, expiresAt);
  }

  /**
   * A fresh link for a sign-in that expired on the way.
   *
   * The state is sealed with the same key that mints it, so a state we can open is
   * a state we sent to that person — an expired link is not a security event, it is
   * a person who read the message too late. Anything we cannot open, or one older
   * than a day, is refused: a link that leaked months ago must not restart itself.
   */
  async restart(state: string): Promise<{ url: string; state: string; expiresAt: number } | null> {
    if ((this.#used.get(state) ?? 0) > this.#now) return null;
    const ticket = this.#open(state);
    if (ticket === null) return null;
    if (ticket.issuedAt + RESTART_TTL_MS <= this.#now) return null;
    return this.start(ticket.userRefHash);
  }

  /** Where the person signs in, and the state the callback comes back with. */
  async start(userRefHash: string): Promise<{ url: string; state: string; expiresAt: number }> {
    const server = await this.#discover();
    const proof = pkce();
    const issuedAt = this.#now;
    const state = this.#seal({ userRefHash, verifier: proof.verifier, issuedAt });
    this.#pending.set(state, {
      userRefHash,
      verifier: proof.verifier,
      expiresAt: issuedAt + PENDING_TTL_MS,
    });
    // Forget sign-ins nobody came back for, so the guard cannot grow without bound.
    for (const [key, entry] of this.#pending) if (entry.expiresAt <= issuedAt) this.#pending.delete(key);
    for (const [key, until] of this.#used) if (until <= issuedAt) this.#used.delete(key);
    return {
      url: authorizationUrl({
        server,
        resource: this.#options.environment.resource,
        clientId: this.#options.clientId,
        redirectUri: this.#options.redirectUri,
        scopes: this.#scopes,
        pkce: proof,
        state,
      }),
      state,
      expiresAt: issuedAt + PENDING_TTL_MS,
    };
  }

  /** The callback: exchange the code and keep the tokens encrypted. */
  async finish(input: { code: string; state: string }): Promise<{ userRefHash: string; expiresAt: number }> {
    const pending = this.#verify(input.state);
    const tokens = await exchangeCode({
      server: await this.#discover(),
      resource: this.#options.environment.resource,
      clientId: this.#options.clientId,
      redirectUri: this.#options.redirectUri,
      code: input.code,
      verifier: pending.verifier,
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      now: () => this.#now,
    });
    await this.#save(pending.userRefHash, tokens);
    // One use only, and only after the exchange worked: a link that failed at the
    // store's own token endpoint is still the person's to retry.
    this.#spend(input.state, pending.expiresAt);
    return { userRefHash: pending.userRefHash, expiresAt: tokens.expiresAt };
  }

  async #save(userRefHash: string, tokens: ChowdeckTokens): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#options.key, iv);
    const plaintext = Buffer.from(JSON.stringify(tokens), 'utf8');
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    await this.#options.store.saveOauthConnection({
      userRefHash,
      provider: CHOWDECK_PROVIDER,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
      savedAt: this.#now,
      // The connection outlives the access token: the refresh token is what keeps it.
      expiresAt: tokens.expiresAt + 30 * 24 * 3600 * 1000,
    });
  }

  /** The tokens for this person, refreshed when they are near expiry. */
  async tokens(userRefHash: string): Promise<ChowdeckTokens | null> {
    const row = await this.#options.store.oauthConnection(userRefHash, CHOWDECK_PROVIDER);
    if (!row) return null;
    let tokens: ChowdeckTokens;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#options.key, Buffer.from(row.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(row.data, 'base64')), decipher.final()]);
      tokens = JSON.parse(plaintext.toString('utf8')) as ChowdeckTokens;
    } catch {
      throw new CommerceError('unauthorized', 'the stored Chowdeck connection could not be read; authorize again');
    }
    if (tokens.expiresAt - REFRESH_MARGIN_MS > this.#now) return tokens;
    if (!tokens.refreshToken) {
      throw new CommerceError('unauthorized', 'the Chowdeck connection expired and cannot be refreshed; authorize again');
    }
    const { server } = await discover(this.#options.environment, this.#options.fetchImpl ?? fetch);
    const refreshed = await refreshTokens({
      server,
      resource: this.#options.environment.resource,
      clientId: this.#options.clientId,
      refreshToken: tokens.refreshToken,
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      now: () => this.#now,
    });
    await this.#save(userRefHash, refreshed);
    return refreshed;
  }

  async disconnect(userRefHash: string): Promise<boolean> {
    return this.#options.store.deleteOauthConnection(userRefHash, CHOWDECK_PROVIDER);
  }

  /** A constant-time check that two states are the same, for callers that compare. */
  static sameState(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }
}
