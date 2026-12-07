/**
 * Agentcard Vault: the person's own card, stored once with a passkey.
 *
 * Unlike Issuing there is no monthly platform fee and no card to size; the person
 * keeps their card, Agentcard keeps it encrypted on their device, and every purchase
 * pauses for their approval. The service only remembers the Agentcard user id.
 */
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { resilientFetch } from '../net/resilient.ts';

const AGENTCARD_BASE = 'https://api.agentcard.sh/api/v2';

export type VaultSessionView = {
  id: string;
  url: string;
  poll_interval: number;
  expires_at: string;
  status: 'pending' | 'linked' | 'expired';
  user_id: string | null;
  test_mode: boolean;
};

type AgentcardSession = {
  id?: string;
  url?: string;
  poll_interval?: number;
  expires_at?: string;
  user_id?: string | null;
  test_mode?: boolean;
};

export class AgentcardVaultSessions {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: typeof fetch;
  #token: { value: string; expiresAt: number } | null = null;

  constructor(clientId: string, clientSecret: string, fetchImpl: typeof fetch = resilientFetch()) {
    if (!clientId || !clientSecret) throw new Error('Agentcard client credentials are required');
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#fetch = fetchImpl;
  }

  async #accessToken(): Promise<string> {
    if (this.#token && Date.now() < this.#token.expiresAt) return this.#token.value;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#clientId,
      client_secret: this.#clientSecret,
    });
    const response = await this.#fetch(`${AGENTCARD_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!response.ok || !data.access_token) throw new Error('Agentcard refused the platform token request');
    const ttl = Math.max(60, (data.expires_in ?? 3600) - 60) * 1000;
    this.#token = { value: data.access_token, expiresAt: Date.now() + ttl };
    return data.access_token;
  }

  async #call(pathname: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const token = await this.#accessToken();
    const response = await this.#fetch(`${AGENTCARD_BASE}${pathname}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      const error = (parsed.error ?? {}) as { message?: string };
      throw new Error(error.message ?? `Agentcard returned HTTP ${response.status}`);
    }
    return parsed;
  }

  /** A fresh link the person opens to store their card. Nothing about the card reaches us. */
  async create(): Promise<VaultSessionView> {
    const data = (await this.#call('/vault_sessions', { method: 'POST', body: '{}' })) as AgentcardSession;
    if (!data.url) throw new Error('Agentcard did not return a vault link');
    return {
      id: String(data.id ?? ''),
      url: data.url,
      poll_interval: Number(data.poll_interval ?? 3),
      expires_at: String(data.expires_at ?? ''),
      status: data.user_id ? 'linked' : 'pending',
      user_id: data.user_id ?? null,
      test_mode: Boolean(data.test_mode),
    };
  }

  async read(id: string): Promise<VaultSessionView> {
    if (!/^vs_[A-Za-z0-9]{8,}$/.test(id)) throw new Error('that is not a vault session id');
    const data = (await this.#call(`/vault_sessions/${id}`)) as AgentcardSession;
    const userId = data.user_id ?? null;
    return {
      id: String(data.id ?? id),
      url: data.url ?? '',
      poll_interval: Number(data.poll_interval ?? 3),
      expires_at: String(data.expires_at ?? ''),
      status: userId ? 'linked' : 'pending',
      user_id: userId,
      test_mode: Boolean(data.test_mode),
    };
  }
}

/** The linked Agentcard user id, in a file only the service account can read. */
export class VaultUserStore {
  readonly #file: string;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#file = path.join(directory, 'vault-user.json');
  }

  read(): { user_id: string; linked_at: string } | null {
    try {
      const parsed = JSON.parse(readFileSync(this.#file, 'utf8')) as { user_id?: string; linked_at?: string };
      return parsed.user_id ? { user_id: parsed.user_id, linked_at: parsed.linked_at ?? '' } : null;
    } catch {
      return null;
    }
  }

  write(userId: string, at = new Date().toISOString()) {
    if (!/^usr_[A-Za-z0-9]{8,}$/.test(userId)) throw new Error('that is not an Agentcard user id');
    writeFileSync(this.#file, JSON.stringify({ user_id: userId, linked_at: at }, null, 1));
    chmodSync(this.#file, 0o600);
  }
}

/** Vault sessions only exist where Agentcard credentials do; otherwise the routes are absent. */
export function vaultSessionsFromEnv(env: NodeJS.ProcessEnv = process.env,
                                     fetchImpl: typeof fetch = resilientFetch()): AgentcardVaultSessions | null {
  const clientId = env.AGENTCARD_CLIENT_ID;
  const clientSecret = env.AGENTCARD_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  try {
    return new AgentcardVaultSessions(clientId, clientSecret, fetchImpl);
  } catch {
    return null;
  }
}
