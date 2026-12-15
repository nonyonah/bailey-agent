/**
 * The vault's limit on a stored card: Agentcard's presets, one per person.
 *
 * A card in the Agentcard Vault is judged by Agentcard before a charge reaches it.
 * Each purchase waits for the cardholder's passkey, and any preset attached to the
 * card can refuse it outright. The cap a person sets on the vault page is that
 * preset: one named for the person, holding a rolling daily ceiling in US dollars,
 * attached to every card they have stored there.
 *
 * Agentcard enforces it. Bailey cannot raise it, and nothing here moves money.
 */
import { CommerceError } from '../core/errors.ts';
import { resilientFetch } from '../net/resilient.ts';

const AGENTCARD_BASE = 'https://api.agentcard.sh/api/v2';

/**
 * The one number a person sets on their card: the most it may spend in a rolling
 * day. A floor and a ceiling in code, so no page and no request can go past them.
 */
export const CARD_LIMIT = {
  floor: '1',
  ceiling: '1000',
  step: '5',
  default: '100',
} as const;

const USD_TEXT = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/;

/** The card limit as the page and the API carry it: plain dollars, two places at most. */
export function readCardLimit(value: unknown): string {
  if (typeof value !== 'string' || !USD_TEXT.test(value.trim())) {
    throw new CommerceError('invalid_input', 'the card limit needs a plain dollar amount, such as 50');
  }
  const amount = Number(value.trim());
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CommerceError('invalid_input', 'the card limit needs an amount above zero');
  }
  if (amount < Number(CARD_LIMIT.floor)) {
    throw new CommerceError('invalid_input', `the card limit cannot be lower than $${CARD_LIMIT.floor} a day`);
  }
  if (amount > Number(CARD_LIMIT.ceiling)) {
    throw new CommerceError('invalid_input', `the card limit cannot be higher than $${CARD_LIMIT.ceiling} a day on this deployment`);
  }
  return amount.toFixed(2);
}

/**
 * One preset per person, named from the same salted hash the limits and orders
 * use. The name is all Agentcard sees, and it cannot be turned back into a person.
 */
export function cardPresetName(userRefHash: string): string {
  if (!/^u_[A-Za-z0-9_-]{22}$/.test(userRefHash)) {
    throw new Error('a user ref hash is needed to name a card preset');
  }
  return `bailey-card-${userRefHash.slice(2)}`;
}

export interface VaultCardView {
  readonly id: string;
  readonly brand: string;
  readonly last4: string;
  readonly expiryMonth: number | null;
  readonly expiryYear: number | null;
}

export interface VaultPresetView {
  readonly name: string;
  /** The rules in Agentcard's own plain words, such as "Up to $50.00 per day." */
  readonly summary: string;
  readonly attachedCards: readonly string[];
}

/** What the API needs from the vault's presets; a test answers with its own. */
export interface VaultPresets {
  cards(userId: string): Promise<VaultCardView[]>;
  read(name: string): Promise<VaultPresetView | null>;
  save(name: string, perDay: string): Promise<VaultPresetView>;
  attach(name: string, cardId: string): Promise<VaultPresetView>;
}

export class AgentcardVaultPresets implements VaultPresets {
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

  async #call(pathname: string, init: RequestInit = {}): Promise<{ status: number; data: Record<string, unknown> }> {
    const token = await this.#accessToken();
    const response = await this.#fetch(`${AGENTCARD_BASE}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: response.status, data: parsed };
  }

  #refusal(data: Record<string, unknown>, status: number): CommerceError {
    const error = (data.error ?? {}) as { code?: string; message?: string };
    return new CommerceError(
      'rail_unavailable',
      error.message ?? `the vault refused the request (${status})`,
      { vault: 'agentcard', code: error.code ?? null },
    );
  }

  /** The cards one vault user has stored: display fields only, never a number. */
  async cards(userId: string): Promise<VaultCardView[]> {
    const { status, data } = await this.#call(`/vault_cards?user_id=${encodeURIComponent(userId)}`);
    if (status >= 400) throw this.#refusal(data, status);
    const rows = Array.isArray(data.data) ? (data.data as Array<Record<string, unknown>>) : [];
    return rows
      .filter((row) => typeof row.id === 'string' && typeof row.last4 === 'string')
      .map((row) => ({
        id: String(row.id),
        brand: String(row.brand ?? 'card'),
        last4: String(row.last4),
        expiryMonth: typeof row.expiry_month === 'number' ? row.expiry_month : null,
        expiryYear: typeof row.expiry_year === 'number' ? row.expiry_year : null,
      }));
  }

  /** One saved preset, or null when Agentcard has none by that name. */
  async read(name: string): Promise<VaultPresetView | null> {
    const { status, data } = await this.#call(`/vault/presets/${encodeURIComponent(name)}`);
    if (status === 404) return null;
    if (status >= 400) throw this.#refusal(data, status);
    return this.#view(name, data);
  }

  /** Save, or replace, this person's preset: a rolling daily cap in US dollars. */
  async save(name: string, perDay: string): Promise<VaultPresetView> {
    const { status, data } = await this.#call(`/vault/presets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ per_day: Number(perDay) }),
    });
    if (status >= 400) throw this.#refusal(data, status);
    return this.#view(name, data);
  }

  /** Put this preset on one stored card. Attaching twice is one attachment. */
  async attach(name: string, cardId: string): Promise<VaultPresetView> {
    const { status, data } = await this.#call(`/vault/presets/${encodeURIComponent(name)}/attachments`, {
      method: 'PUT',
      body: JSON.stringify({ kind: 'card', target_id: cardId }),
    });
    if (status >= 400) throw this.#refusal(data, status);
    return this.#view(name, data);
  }

  #view(name: string, data: Record<string, unknown>): VaultPresetView {
    const attachments = Array.isArray(data.attachments) ? (data.attachments as Array<Record<string, unknown>>) : [];
    return {
      name: typeof data.name === 'string' ? data.name : name,
      summary: String(data.summary ?? ''),
      attachedCards: attachments
        .filter((entry) => typeof entry.target_id === 'string' && entry.target_id !== '')
        .map((entry) => String(entry.target_id)),
    };
  }
}

/** Presets need the same Agentcard credentials the vault sessions do. */
export function vaultPresetsFromEnv(env: NodeJS.ProcessEnv = process.env,
                                    fetchImpl: typeof fetch = resilientFetch()): AgentcardVaultPresets | null {
  const clientId = env.AGENTCARD_CLIENT_ID;
  const clientSecret = env.AGENTCARD_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  try {
    return new AgentcardVaultPresets(clientId, clientSecret, fetchImpl);
  } catch {
    return null;
  }
}
