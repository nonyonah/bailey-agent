/**
 * The way out through Photon: one REST call per message, one per typing signal,
 * and the calls that hand a tester their line and register the webhook.
 *
 * Photon 2.0 is a plain JSON API behind a project key: a message names the
 * Space it belongs in and the agent user that sends it, and the key stays on
 * the server. Nothing here retries on its own; a send carries the caller's
 * idempotency key so a retry of the same reply is the same message.
 */

export const PHOTON_API_BASE = 'https://api.photon.codes/v1';
export const PHOTON_API_VERSION = '2026-07-01';

export interface PhotonClientOptions {
  /** The project the key belongs to, `pho_prj_…`. */
  readonly projectId: string;
  /** The project API key, `pho_sk_…` (or an account service key, `pho_ask_…`). */
  readonly apiKey: string;
  readonly apiBase?: string;
  readonly apiVersion?: string;
  /** How long one call may hang before it is given up. */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface PhotonSendInput {
  /** The conversation the person wrote in. */
  readonly spaceId: string;
  /** Our agent's user id in that conversation (`receivedBy.id`). */
  readonly senderId: string;
  readonly text: string;
  /** The same key for a retry of the same reply: Photon sends it once. */
  readonly idempotencyKey?: string;
}

export interface PhotonTypingInput {
  readonly spaceId: string;
  readonly senderId: string;
  readonly active: boolean;
}

export type PhotonPlatform = 'imessage' | 'whatsapp';

export interface PhotonAssignment {
  readonly id: string;
  readonly handle: string;
  /** The number the person texts first; Photon pairs it with their handle. */
  readonly assignedPhoneNumber: string;
  readonly optIn: { readonly state: string; readonly receivedAt?: string | null } | null;
}

export interface PhotonWebhookDestination {
  readonly id: string;
  readonly url: string;
  /** Returned once, when the destination is created; store it as PHOTON_WEBHOOK_SECRET. */
  readonly signingSecret: string | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function assignmentOf(raw: unknown): PhotonAssignment {
  const row = record(raw) ?? {};
  const optIn = record(row.optIn);
  return {
    id: text(row.id),
    handle: text(row.handle),
    assignedPhoneNumber: text(row.assignedPhoneNumber),
    optIn: optIn === null ? null : { state: text(optIn.state) || 'unknown', ...(typeof optIn.receivedAt === 'string' ? { receivedAt: optIn.receivedAt } : {}) },
  };
}

export class PhotonClient {
  readonly #projectId: string;
  readonly #apiKey: string;
  readonly #apiBase: string;
  readonly #apiVersion: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: PhotonClientOptions) {
    const projectId = text(options.projectId);
    const apiKey = text(options.apiKey);
    if (projectId === '') throw new Error('a Photon project id is required');
    if (apiKey === '') throw new Error('a Photon API key is required');
    this.#projectId = projectId;
    this.#apiKey = apiKey;
    this.#apiBase = (options.apiBase ?? PHOTON_API_BASE).replace(/\/+$/, '');
    this.#apiVersion = options.apiVersion ?? PHOTON_API_VERSION;
    this.#timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0 ? (options.timeoutMs as number) : 15_000;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  /** The project this client's key belongs to: every event we accept must name it. */
  get projectId(): string {
    return this.#projectId;
  }

  async #call<T>(method: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ data: T; location: string | null }> {
    const response = await this.#fetch(`${this.#apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#apiKey}`,
        'photon-version': this.#apiVersion,
        'content-type': 'application/json',
        accept: 'application/json',
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const raw = await response.text();
    let data: unknown = null;
    try {
      data = raw === '' ? null : (JSON.parse(raw) as unknown);
    } catch {
      data = null;
    }
    if (!response.ok) {
      const problem = record(data) ?? {};
      const code = text(problem.code);
      const said = text(problem.detail) || text(problem.title) || raw.slice(0, 200) || 'the request was refused';
      throw new Error(`Photon refused the request (${response.status}${code === '' ? '' : ` ${code}`}): ${said}`);
    }
    return { data: data as T, location: response.headers.get('location') };
  }

  #messagesPath(): string {
    return `/projects/${encodeURIComponent(this.#projectId)}/messages`;
  }

  /** A plain text message in the conversation. Returns the message id when Photon names one. */
  async sendText(input: PhotonSendInput): Promise<string | null> {
    const { data, location } = await this.#call<Record<string, unknown>>(
      'POST',
      this.#messagesPath(),
      {
        spaceId: input.spaceId,
        senderId: input.senderId,
        content: { type: 'text', format: 'plain', text: input.text },
      },
      input.idempotencyKey ? { 'idempotency-key': input.idempotencyKey } : {},
    );
    const id = text(record(data)?.id);
    if (id !== '') return id;
    const fromLocation = location === null ? '' : location.split('/').filter((part) => part !== '').pop() ?? '';
    return fromLocation === '' ? null : fromLocation;
  }

  /** Start or stop the typing indicator, where the channel shows one. */
  async typing(input: PhotonTypingInput): Promise<void> {
    await this.#call<unknown>('POST', this.#messagesPath(), {
      spaceId: input.spaceId,
      senderId: input.senderId,
      content: { type: 'typing', active: input.active },
    });
  }

  /**
   * Give one person a shared line. Photon pairs their handle with a number from
   * the pool and returns it as `assignedPhoneNumber`; they must text that
   * number from the handle before the agent can reply.
   */
  async assign(platform: PhotonPlatform, handle: string, idempotencyKey: string): Promise<PhotonAssignment> {
    const { data } = await this.#call<unknown>(
      'POST',
      `/projects/${encodeURIComponent(this.#projectId)}/platforms/${platform}/assignments`,
      { handle },
      { 'idempotency-key': idempotencyKey },
    );
    return assignmentOf(data);
  }

  /** Register the webhook destination. The signing secret comes back only in this answer. */
  async createWebhookDestination(input: { url: string; name: string; events?: readonly string[]; idempotencyKey?: string }): Promise<PhotonWebhookDestination> {
    const { data } = await this.#call<Record<string, unknown>>(
      'POST',
      `/projects/${encodeURIComponent(this.#projectId)}/webhooks/destinations`,
      {
        apiVersion: this.#apiVersion,
        enabledEvents: [...(input.events ?? ['message.received'])],
        name: input.name,
        url: input.url,
      },
      input.idempotencyKey ? { 'idempotency-key': input.idempotencyKey } : {},
    );
    const row = record(data) ?? {};
    return {
      id: text(row.id),
      url: text(row.url) || input.url,
      signingSecret: typeof row.signingSecret === 'string' && row.signingSecret !== '' ? row.signingSecret : null,
    };
  }
}
