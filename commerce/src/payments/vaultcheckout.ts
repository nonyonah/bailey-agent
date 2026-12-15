/**
 * Paying a merchant's checkout with the card a person stored in the vault.
 *
 * The card never enters the browser. The agent fills the store's form with a
 * placeholder, the page sends it to the store's own payment processor, and that
 * one request is paused. Agentcard turns it into an approval the person gives
 * with their passkey on their own device: the device sends the real card to the
 * processor, and the processor's answer is replayed into the paused request as
 * if the page had sent the card itself.
 *
 * This is the API half: matching a captured request to the processor Agentcard
 * recognises, creating the authorization, and reading it until the person has
 * answered. The browser half is in `browser/vaultpay.ts`.
 */
import { CommerceError } from '../core/errors.ts';
import { resilientFetch } from '../net/resilient.ts';

const AGENTCARD_BASE = 'https://api.agentcard.sh/api/v2';

/** One request a merchant page made to its processor, exactly as the browser sent it. */
export interface CapturedProcessorRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** A processor Agentcard can pause: its name, the URL it matches, and its hosts. */
export interface CheckoutRecognizer {
  readonly psp: string;
  readonly pattern: RegExp;
  readonly hosts: readonly RegExp[];
}

export interface CheckoutLineItem {
  readonly title: string;
  readonly quantity: number;
  /** The line's total, in the currency's smallest unit. */
  readonly unitAmount?: number;
}

export interface CheckoutAuthorizationCreate {
  /** The vault user whose stored card pays. */
  readonly user: string;
  /** What the person sees on the approval screen. */
  readonly merchant: string;
  /** The origin of the checkout page, such as `https://www.supermart.ng`. */
  readonly checkoutOrigin: string;
  /** The amount the order was approved for, in the currency's smallest unit. */
  readonly amount?: number;
  /** ISO 4217 code, lower case, when the amount is stated. */
  readonly currency?: string;
  readonly psp: string;
  readonly request: CapturedProcessorRequest;
  readonly lineItems?: readonly CheckoutLineItem[];
}

/** What the processor answered when the person's device sent the real card. */
export interface ProcessorReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface VaultAuthorization {
  readonly id: string;
  /** `awaiting_approval`, `approved`, `declined` or `expired`. */
  readonly status: string;
  /** Where the person approves it, when they have to. Absent on an auto-approved purchase. */
  readonly approvalUrl: string | null;
  readonly approvalExpiresAt: string | null;
  readonly psp: string | null;
  readonly mode: string | null;
  readonly executionMode: string | null;
  readonly amount: number | null;
  readonly currency: string | null;
  readonly amountDisplay: string | null;
  readonly chargedAmount: number | null;
  readonly chargedKind: string | null;
  readonly response: ProcessorReply | null;
  readonly reason: string | null;
}

export interface VaultCheckouts {
  recognizers(): Promise<CheckoutRecognizer[]>;
  create(input: CheckoutAuthorizationCreate): Promise<VaultAuthorization>;
  read(id: string): Promise<VaultAuthorization>;
}

/** The recogniser a captured request matches, or none when no processor is paused for it. */
export function recognizerFor(recognizers: readonly CheckoutRecognizer[], url: string): CheckoutRecognizer | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // Patterns are written against the host and path, without the scheme.
  const subject = `${parsed.host}${parsed.pathname}`;
  return recognizers.find((recognizer) => recognizer.pattern.test(subject)) ?? null;
}

/** A refusal, in the API's own words for the kind of refusal it was. */
function refusal(status: number, error: { code?: string; message?: string }): CommerceError {
  const code = String(error.code ?? '');
  const message = error.message || `the vault refused the request (${status})`;
  if (status === 403 && (code === 'merchant_denied' || code === 'merchant_blocked')) {
    return new CommerceError('merchant_blocked', message, { vault: 'agentcard', code });
  }
  if (status === 403 && /^(spend|cap|limit|amount|budget)/.test(code)) {
    return new CommerceError('spend_cap', message, { vault: 'agentcard', code });
  }
  if (status === 404) return new CommerceError('not_found', message, { vault: 'agentcard', code });
  if (status === 409) return new CommerceError('conflict', message, { vault: 'agentcard', code });
  if (status === 400) return new CommerceError('invalid_input', message, { vault: 'agentcard', code });
  return new CommerceError('rail_unavailable', message, { vault: 'agentcard', code });
}

function replyFrom(raw: unknown): ProcessorReply | null {
  if (!raw || typeof raw !== 'object') return null;
  const reply = raw as Record<string, unknown>;
  if (typeof reply.status !== 'number' || typeof reply.body !== 'string') return null;
  const headers: Record<string, string> = {};
  if (reply.headers && typeof reply.headers === 'object') {
    for (const [name, value] of Object.entries(reply.headers as Record<string, unknown>)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
  }
  return { status: reply.status, headers, body: reply.body };
}

function authorizationFrom(data: Record<string, unknown>): VaultAuthorization {
  const text = (key: string): string | null => (typeof data[key] === 'string' && data[key] !== '' ? (data[key] as string) : null);
  const whole = (key: string): number | null => (typeof data[key] === 'number' ? (data[key] as number) : null);
  return {
    id: String(data.id ?? ''),
    status: String(data.status ?? 'awaiting_approval'),
    approvalUrl: text('approvalUrl') ?? text('approval_url'),
    approvalExpiresAt: text('expiresAt') ?? text('expires_at'),
    psp: text('psp'),
    mode: text('mode'),
    executionMode: text('execution_mode'),
    amount: whole('amount'),
    currency: text('currency'),
    amountDisplay: text('amount_display'),
    chargedAmount: whole('charged_amount'),
    chargedKind: text('charged_kind'),
    response: replyFrom(data.response),
    reason: text('reason'),
  };
}

function recognizersFrom(rows: unknown): CheckoutRecognizer[] {
  if (!Array.isArray(rows)) return [];
  const out: CheckoutRecognizer[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    if (typeof entry.psp !== 'string' || typeof entry.match !== 'string') continue;
    let pattern: RegExp;
    try {
      pattern = new RegExp(entry.match);
    } catch {
      continue;
    }
    const hosts = Array.isArray(entry.hosts)
      ? entry.hosts.flatMap((host) => {
          if (typeof host !== 'string') return [];
          try {
            return [new RegExp(host)];
          } catch {
            return [];
          }
        })
      : [];
    out.push({ psp: entry.psp, pattern, hosts });
  }
  return out;
}

export class AgentcardVaultCheckouts implements VaultCheckouts {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: typeof fetch;
  #token: { value: string; expiresAt: number } | null = null;
  #recognizers: { list: CheckoutRecognizer[]; at: number } | null = null;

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

  async #call(pathname: string, init: RequestInit = {}): Promise<{ status: number; data: unknown }> {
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
    const data = text ? (JSON.parse(text) as unknown) : {};
    return { status: response.status, data };
  }

  /** The processors Agentcard can pause, read once and kept for an hour. */
  async recognizers(): Promise<CheckoutRecognizer[]> {
    if (this.#recognizers && Date.now() - this.#recognizers.at < 3_600_000) return this.#recognizers.list;
    const { status, data } = await this.#call('/checkout/recognizers');
    if (status >= 400) {
      const error = ((data as Record<string, unknown>).error ?? {}) as { code?: string; message?: string };
      throw refusal(status, error);
    }
    const list = recognizersFrom(data);
    this.#recognizers = { list, at: Date.now() };
    return list;
  }

  /** Pause one captured processor request for the person to approve on their own device. */
  async create(input: CheckoutAuthorizationCreate): Promise<VaultAuthorization> {
    const body: Record<string, unknown> = {
      user: input.user,
      merchant: input.merchant,
      checkout_origin: input.checkoutOrigin,
      psp: input.psp,
      request: {
        url: input.request.url,
        method: input.request.method,
        headers: input.request.headers,
        ...(input.request.body === undefined ? {} : { body: input.request.body }),
      },
    };
    if (input.amount !== undefined && input.currency !== undefined) {
      body.amount = input.amount;
      body.currency = input.currency;
    }
    if (input.lineItems && input.lineItems.length > 0) {
      body.line_items = input.lineItems.map((item) => ({
        title: item.title,
        quantity: item.quantity,
        ...(item.unitAmount === undefined ? {} : { unit_amount: item.unitAmount }),
      }));
    }
    const { status, data } = await this.#call('/checkout/authorizations', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (status >= 400) {
      const error = ((data as Record<string, unknown>).error ?? {}) as { code?: string; message?: string };
      throw refusal(status, error);
    }
    return authorizationFrom(data as Record<string, unknown>);
  }

  /** Where the authorization is now: waiting, approved with the processor's answer, or refused. */
  async read(id: string): Promise<VaultAuthorization> {
    const { status, data } = await this.#call(`/checkout/authorizations/${encodeURIComponent(id)}`);
    if (status >= 400) {
      const error = ((data as Record<string, unknown>).error ?? {}) as { code?: string; message?: string };
      throw refusal(status, error);
    }
    return authorizationFrom(data as Record<string, unknown>);
  }
}

/** The checkout rail exists only where Agentcard's credentials do, as the vault sessions do. */
export function vaultCheckoutsFromEnv(env: NodeJS.ProcessEnv = process.env,
                                      fetchImpl: typeof fetch = resilientFetch()): AgentcardVaultCheckouts | null {
  const clientId = env.AGENTCARD_CLIENT_ID;
  const clientSecret = env.AGENTCARD_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  try {
    return new AgentcardVaultCheckouts(clientId, clientSecret, fetchImpl);
  } catch {
    return null;
  }
}
