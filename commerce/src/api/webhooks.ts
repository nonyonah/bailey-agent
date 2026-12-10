/**
 * Outgoing order.updated deliveries to developers.
 *
 * Every delivery is signed with a timestamp, so a receiver can reject a replay
 * outside a short window. A status is delivered once: the deliveries table holds
 * one row per order and status. 4xx stops and is recorded; 5xx and network
 * errors retry with backoff and give up after eight tries rather than hammering
 * a developer's endpoint forever.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Store } from '../core/store.ts';

export const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_ATTEMPTS = 8;

export interface SecretResolver {
  (secretId: string): string | null | Promise<string | null>;
}

/** `t=<unix seconds>,v1=<hex>` over `<t>.<body>`. */
export function sign(secret: string, body: string, at = Date.now()): string {
  if (typeof secret !== 'string' || secret.length < 16) throw new RangeError('webhook secret is too short');
  const timestamp = Math.floor(at / 1000);
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export function verify(secret: string, body: string, header: string, now = Date.now(), tolerance = SIGNATURE_TOLERANCE_SECONDS): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp)) return false;
  if (Math.abs(Math.floor(now / 1000) - timestamp) > tolerance) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest();
  const given = Buffer.from(match[2] as string, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface WebhookAttempt {
  readonly deliveryId: string;
  readonly url: string;
  readonly attempts: number;
  readonly status: number | null;
  readonly outcome: 'delivered' | 'retry' | 'stopped';
  readonly reason?: string;
}

export interface WebhookSenderOptions {
  readonly store: Store;
  readonly resolveSecret: SecretResolver;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class WebhookSender {
  readonly #options: WebhookSenderOptions;

  constructor(options: WebhookSenderOptions) {
    this.#options = options;
  }

  /** One pass over what is due. Returns what happened, for the operator log. */
  async deliverDue(limit = 20): Promise<WebhookAttempt[]> {
    const now = this.#options.now?.() ?? Date.now();
    const send = this.#options.fetchImpl ?? fetch;
    const attempts: WebhookAttempt[] = [];
    for (const pending of await this.#options.store.pendingDeliveries(now, limit)) {
      if (!/^https:\/\//.test(pending.url)) {
        await this.#options.store.markUndelivered(pending.id, 'webhook url is not https', null);
        attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status: null, outcome: 'stopped', reason: 'not https' });
        continue;
      }
      const secret = pending.webhookSecretId ? await this.#options.resolveSecret(pending.webhookSecretId) : null;
      if (!secret) {
        await this.#options.store.markUndelivered(pending.id, 'webhook secret is not configured', null);
        attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status: null, outcome: 'stopped', reason: 'no secret' });
        continue;
      }
      let status: number | null = null;
      try {
        const response = await send(pending.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-bailey-signature': sign(secret, pending.payload, now),
            'x-bailey-event': 'order.updated',
            'idempotency-key': pending.id,
          },
          body: pending.payload,
          signal: AbortSignal.timeout(10_000),
        });
        status = response.status;
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'delivery failed';
        await this.#options.store.markUndelivered(pending.id, reason, nextAttempt(pending.attempts + 1, now));
        attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status: null, outcome: 'retry', reason });
        continue;
      }
      if (status >= 200 && status < 300) {
        await this.#options.store.markDelivered(pending.id, now);
        attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status, outcome: 'delivered' });
        continue;
      }
      if (status >= 500) {
        const next = pending.attempts + 1 >= MAX_ATTEMPTS ? null : nextAttempt(pending.attempts + 1, now);
        await this.#options.store.markUndelivered(pending.id, `http ${status}`, next);
        attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status, outcome: next ? 'retry' : 'stopped', reason: `http ${status}` });
        continue;
      }
      // 4xx is the developer's endpoint refusing us: retrying will not help.
      await this.#options.store.markUndelivered(pending.id, `http ${status}`, null);
      attempts.push({ deliveryId: pending.id, url: pending.url, attempts: pending.attempts, status, outcome: 'stopped', reason: `http ${status}` });
    }
    return attempts;
  }
}

function nextAttempt(attempt: number, now: number): number {
  const delaySeconds = Math.min(2 ** attempt * 30, 6 * 3600);
  return now + delaySeconds * 1000;
}

/** The body a developer receives. Amounts are integer units, keyed by status. */
export function orderUpdatedPayload(order: {
  id: string;
  developerId: string;
  merchant: string;
  status: string;
  total: { currency: string; units: number };
  receipt: string | null;
  updatedAt: number;
}): string {
  return JSON.stringify({
    event: 'order.updated',
    order_id: order.id,
    developer_id: order.developerId,
    merchant: order.merchant,
    status: order.status,
    total: order.total,
    receipt: order.receipt,
    updated_at: new Date(order.updatedAt).toISOString(),
  });
}
