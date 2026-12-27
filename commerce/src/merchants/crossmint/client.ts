/**
 * Crossmint Agent Checkouts: buying on any merchant website through Crossmint.
 *
 * A checkout is a conversation. We start a run with a product link, a task and
 * a spending cap; Crossmint runs the merchant's checkout (its agentic protocol
 * when the store speaks one, its own browser otherwise), asks us typed
 * questions when it needs something, and at the payment step we answer with an
 * order intent id from Agent Cards. The card never leaves Crossmint's vault, so
 * nothing here ever sees a card number.
 *
 * Every call is made on behalf of one user: the server key authenticates the
 * project, and `x-crossmint-user-id` names whose checkout, browser profile and
 * saved card are in play.
 */
import { randomUUID } from 'node:crypto';
import { CommerceError } from '../../core/errors.ts';

export const CROSSMINT_CHECKOUTS_BASE = 'https://www.crossmint.com/api/unstable/agent-checkouts';

export type CrossmintCheckoutStatus =
  | 'queued'
  | 'running'
  | 'awaiting_input'
  | 'succeeded'
  | 'blocked'
  | 'failed'
  | 'cancelled';

/** A checkout that will not change again. */
export const CROSSMINT_FINAL_STATUSES: ReadonlySet<CrossmintCheckoutStatus> = new Set([
  'succeeded',
  'blocked',
  'failed',
  'cancelled',
]);

/** A decimal string and an ISO 4217 code, as Crossmint writes money. */
export interface CrossmintMoney {
  readonly amount: string;
  readonly currency: string;
}

export interface CrossmintPaymentLine {
  readonly kind?: string;
  readonly label?: string;
  readonly detail?: string;
  readonly quantity?: string;
  readonly amount?: string;
  readonly pending?: boolean;
  readonly included?: boolean;
  readonly discounts?: ReadonlyArray<{ readonly label?: string; readonly amount?: string }>;
}

/** The payment step: the merchant is ready to charge and wants an order intent. */
export interface CrossmintPaymentInteraction {
  readonly kind: 'payment';
  readonly purpose?: string;
  /** `card` takes an order intent; `klarna` has an `authorizationUrl` and takes no answer. */
  readonly method: string;
  readonly amount?: {
    readonly kind?: 'exact' | 'maximum' | string;
    readonly value: string;
    readonly currency: string;
    readonly breakdown?: readonly CrossmintPaymentLine[];
  };
  readonly merchant?: { readonly url?: string; readonly name?: string; readonly countryCode?: string };
  readonly authorizationUrl?: string;
}

export interface CrossmintFormOption {
  readonly value: string;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly placeholder?: boolean;
}

export interface CrossmintFormSelection {
  readonly kind?: 'one' | 'many' | string;
  readonly min?: number;
  readonly max?: number;
}

export interface CrossmintFormField {
  readonly key: string;
  readonly label?: string;
  readonly required?: boolean;
  /** `protected` fields (passwords, one-time codes) are collected by Crossmint, never by us. */
  readonly handling?: 'standard' | 'protected' | string;
  readonly input?: {
    readonly kind?: string;
    readonly display?: string;
    readonly placeholder?: string;
    readonly autoComplete?: string;
    readonly inputMode?: string;
    /** A choice field carries its selection kind and options inside `input`. */
    readonly selection?: CrossmintFormSelection;
    readonly options?: readonly CrossmintFormOption[];
  };
  /** Older shape: selection and options beside the input. */
  readonly selection?: CrossmintFormSelection & { readonly options?: readonly CrossmintFormOption[] };
}

/** A question the merchant asked: the checkout waits for an answer before it moves on. */
export interface CrossmintFormInteraction {
  readonly kind: 'form';
  readonly fields?: readonly CrossmintFormField[];
}

export type CrossmintInteraction =
  | CrossmintPaymentInteraction
  | CrossmintFormInteraction
  | { readonly kind: string; readonly [key: string]: unknown };

export interface CrossmintRequiredAction {
  readonly requestId: string;
  readonly request?: {
    readonly interaction?: CrossmintInteraction;
    readonly question?: string;
    readonly expiresAt?: string;
  };
  readonly expiresAt?: string;
}

export interface CrossmintCheckoutResult {
  readonly summary?: string;
  /** Why a checkout was blocked, for example `merchant.human_verification_required`. */
  readonly code?: string;
  readonly purchase?: {
    readonly kind?: 'receipt_captured' | 'confirmed_without_receipt' | string;
    readonly receipt?: { readonly total?: CrossmintMoney; readonly merchantOrderId?: string };
  };
}

export interface CrossmintCheckoutRun {
  readonly runId: string;
  readonly status: CrossmintCheckoutStatus;
  readonly requiredAction?: CrossmintRequiredAction | null;
  readonly result?: CrossmintCheckoutResult | null;
  /** Why a checkout failed, for example `input_expired` or `reconciliation_required`. */
  readonly reason?: string | null;
  readonly browser?: { readonly embedUrl?: string } | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface CrossmintBrowserProfile {
  readonly id: string;
  readonly label?: string;
}

export interface CrossmintCheckoutInput {
  readonly startUrl: string;
  readonly task: string;
  readonly maxCost: CrossmintMoney;
  readonly profileId?: string;
}

export interface CrossmintCheckoutsOptions {
  readonly serverKey: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export type CrossmintMessagePart =
  | {
      readonly type: 'input_response';
      readonly requestId: string;
      readonly action: 'submit';
      readonly response:
        | { readonly kind: 'form'; readonly answers: Readonly<Record<string, unknown>> }
        | { readonly kind: 'payment'; readonly orderIntentId: string };
    }
  | { readonly type: 'text'; readonly text: string };

export function isPaymentInteraction(interaction: CrossmintInteraction | undefined): interaction is CrossmintPaymentInteraction {
  return interaction?.kind === 'payment';
}

export function isFormInteraction(interaction: CrossmintInteraction | undefined): interaction is CrossmintFormInteraction {
  return interaction?.kind === 'form';
}

export function isFinalCheckout(status: CrossmintCheckoutStatus): boolean {
  return CROSSMINT_FINAL_STATUSES.has(status);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CommerceError('invalid_input', `${field} is required`);
  }
  return value.trim();
}

export class CrossmintCheckoutsClient {
  readonly #serverKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: CrossmintCheckoutsOptions) {
    this.#serverKey = requireText(options.serverKey, 'a Crossmint server key');
    this.#baseUrl = (options.baseUrl ?? CROSSMINT_CHECKOUTS_BASE).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** One browser profile per user keeps them signed in at the merchant between checkouts. */
  async createBrowserProfile(userId: string, label?: string): Promise<CrossmintBrowserProfile> {
    const body = await this.#request<{ id?: unknown }>(userId, 'POST', '/browser-profiles', label ? { label } : {});
    const id = requireText(body?.id, 'the browser profile id');
    return { id, ...(label ? { label } : {}) };
  }

  async listBrowserProfiles(userId: string): Promise<CrossmintBrowserProfile[]> {
    const body = await this.#request<unknown>(userId, 'GET', '/browser-profiles');
    const list = Array.isArray(body)
      ? body
      : Array.isArray((body as { profiles?: unknown })?.profiles)
        ? (body as { profiles: unknown[] }).profiles
        : Array.isArray((body as { browserProfiles?: unknown })?.browserProfiles)
          ? (body as { browserProfiles: unknown[] }).browserProfiles
          : Array.isArray((body as { data?: unknown })?.data)
            ? (body as { data: unknown[] }).data
            : [];
    return list
      .map((entry) => entry as { id?: unknown; label?: unknown })
      .filter((entry) => typeof entry?.id === 'string' && entry.id !== '')
      .map((entry) => ({ id: entry.id as string, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) }));
  }

  async createCheckout(userId: string, input: CrossmintCheckoutInput): Promise<{ runId: string }> {
    let start: URL;
    try {
      start = new URL(requireText(input.startUrl, 'a start URL'));
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      throw new CommerceError('invalid_input', `${input.startUrl} is not a product link`);
    }
    if (start.protocol !== 'https:' && start.protocol !== 'http:') {
      throw new CommerceError('invalid_input', 'a product link must be http or https');
    }
    const task = requireText(input.task, 'a checkout task');
    const amount = requireText(input.maxCost?.amount, 'a spending cap');
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
      throw new CommerceError('invalid_input', 'a spending cap must be a positive decimal amount');
    }
    const currency = requireText(input.maxCost?.currency, 'a currency').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new CommerceError('invalid_input', 'a currency must be a three-letter ISO code');
    }
    const body: Record<string, unknown> = {
      request: { startUrl: start.toString(), task },
      constraints: { maxCost: { amount, currency } },
    };
    if (input.profileId) body.browser = { profileId: requireText(input.profileId, 'a browser profile id') };
    const answer = await this.#request<{ runId?: unknown }>(userId, 'POST', '', body);
    return { runId: requireText(answer?.runId, 'the checkout run id') };
  }

  async getCheckout(userId: string, runId: string): Promise<CrossmintCheckoutRun> {
    const id = requireText(runId, 'a checkout run id');
    const run = await this.#request<CrossmintCheckoutRun>(userId, 'GET', `/${encodeURIComponent(id)}`);
    if (!run || typeof run !== 'object' || typeof run.status !== 'string') {
      throw new CommerceError('store_unavailable', 'Crossmint sent a checkout with no status');
    }
    return { ...run, runId: typeof run.runId === 'string' && run.runId !== '' ? run.runId : id };
  }

  /** Send free text or an input response into the run. */
  async sendMessage(
    userId: string,
    runId: string,
    parts: readonly CrossmintMessagePart[],
    messageId?: string,
  ): Promise<{ messageId: string; status: string }> {
    const id = requireText(runId, 'a checkout run id');
    if (!Array.isArray(parts) || parts.length === 0) {
      throw new CommerceError('invalid_input', 'a message needs at least one part');
    }
    const answer = await this.#request<{ messageId?: unknown; status?: unknown }>(
      userId,
      'POST',
      `/${encodeURIComponent(id)}/messages`,
      { id: messageId ?? `msg_${randomUUID()}`, parts },
    );
    return {
      messageId: typeof answer?.messageId === 'string' ? answer.messageId : '',
      status: typeof answer?.status === 'string' ? answer.status : 'accepted',
    };
  }

  /** Answer a form question with one value per requested field key. */
  async answerForm(
    userId: string,
    runId: string,
    requestId: string,
    answers: Readonly<Record<string, unknown>>,
  ): Promise<{ messageId: string; status: string }> {
    return this.sendMessage(userId, runId, [
      {
        type: 'input_response',
        requestId: requireText(requestId, 'a request id'),
        action: 'submit',
        response: { kind: 'form', answers },
      },
    ]);
  }

  /** Answer the payment step with an approved order intent from Agent Cards. */
  async payWithOrderIntent(
    userId: string,
    runId: string,
    requestId: string,
    orderIntentId: string,
  ): Promise<{ messageId: string; status: string }> {
    return this.sendMessage(userId, runId, [
      {
        type: 'input_response',
        requestId: requireText(requestId, 'a request id'),
        action: 'submit',
        response: { kind: 'payment', orderIntentId: requireText(orderIntentId, 'an order intent id') },
      },
    ]);
  }

  /** Ask Crossmint to stop. The run reaches `cancelled` once the agent stops. */
  async cancelCheckout(userId: string, runId: string): Promise<void> {
    const id = requireText(runId, 'a checkout run id');
    await this.#request<unknown>(userId, 'POST', `/${encodeURIComponent(id)}/cancel`);
  }

  async #request<T>(userId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const user = requireText(userId, 'a Crossmint user id');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    const mutating = method !== 'GET';
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          'X-API-KEY': this.#serverKey,
          'x-crossmint-user-id': user,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new CommerceError(
          mutating ? 'outcome_unknown' : 'store_unavailable',
          'Crossmint did not answer in time',
        );
      }
      throw new CommerceError('store_unavailable', 'Crossmint could not be reached');
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const detail = parsed as { message?: unknown; code?: unknown } | null;
      const message =
        typeof detail?.message === 'string' && detail.message.trim() !== ''
          ? detail.message.trim()
          : `Crossmint answered ${response.status}`;
      const code =
        response.status === 401
          ? 'unauthorized'
          : response.status === 403
            ? 'forbidden'
            : response.status === 404
              ? 'not_found'
              : response.status === 409
                ? 'conflict'
                : response.status === 429
                  ? 'rate_limited'
                  : response.status === 400 || response.status === 422
                    ? 'invalid_input'
                    : 'store_unavailable';
      throw new CommerceError(code, message, {
        status: response.status,
        ...(typeof detail?.code === 'string' ? { crossmintCode: detail.code } : {}),
      });
    }
    if (parsed === null) {
      if (text.trim() === '') return {} as T;
      throw new CommerceError('store_unavailable', 'Crossmint sent an answer that is not JSON');
    }
    return parsed as T;
  }
}
