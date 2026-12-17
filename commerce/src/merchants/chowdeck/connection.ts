/**
 * A person's Chowdeck connection: authorize once, then call tools as them.
 *
 * The tokens are the credential, so they are encrypted before they reach the
 * database and are only ever read back through this class. Access tokens last an
 * hour and refresh tokens rotate, so a read near expiry refreshes and stores the
 * new pair together — the old refresh token is dead the moment it is used.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
const PENDING_TTL_MS = 10 * 60_000;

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
  readonly server: AuthorizationServerMetadata;
  readonly expiresAt: number;
}

export class ChowdeckConnections {
  readonly #options: ChowdeckConnectionOptions;
  readonly #pending = new Map<string, Pending>();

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

  /** A signed state, so a callback cannot be replayed for someone else. */
  #sign(userRefHash: string, nonce: string, issuedAt: number): string {
    return createHmac('sha256', this.#options.key)
      .update(`${userRefHash}|${nonce}|${issuedAt}`)
      .digest('base64url');
  }

  #verify(state: string): Pending {
    const pending = this.#pending.get(state);
    if (!pending) throw new CommerceError('invalid_input', 'this authorization is unknown or already used; start again');
    if (pending.expiresAt <= this.#now) {
      this.#pending.delete(state);
      throw new CommerceError('quote_expired', 'this authorization expired; start again');
    }
    return pending;
  }

  /** Where the person signs in, and the state the callback comes back with. */
  async start(userRefHash: string): Promise<{ url: string; state: string; expiresAt: number }> {
    const { server } = await discover(this.#options.environment, this.#options.fetchImpl ?? fetch);
    const proof = pkce();
    const nonce = randomBytes(16).toString('base64url');
    const issuedAt = this.#now;
    const state = `${nonce}.${issuedAt}.${this.#sign(userRefHash, nonce, issuedAt)}`;
    this.#pending.set(state, {
      userRefHash,
      verifier: proof.verifier,
      server,
      expiresAt: issuedAt + PENDING_TTL_MS,
    });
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
    // One use only: a replayed callback must not mint a second connection.
    this.#pending.delete(input.state);
    const tokens = await exchangeCode({
      server: pending.server,
      resource: this.#options.environment.resource,
      clientId: this.#options.clientId,
      redirectUri: this.#options.redirectUri,
      code: input.code,
      verifier: pending.verifier,
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      now: () => this.#now,
    });
    await this.#save(pending.userRefHash, tokens);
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
