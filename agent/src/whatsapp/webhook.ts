/**
 * What WhatsApp sends this service, and how we know it is really WhatsApp.
 *
 * The Cloud API signs every webhook body with the Meta app secret in
 * X-Hub-Signature-256: HMAC-SHA256 over the exact bytes it posted. Nothing in
 * the body is trusted before that check, because the body decides whose phone
 * writes to a model that can place orders.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface InboundMessage {
  /** WhatsApp's own message id; two deliveries of one message carry the same id. */
  readonly id: string;
  /** The sender's wa_id: digits only, country code first. */
  readonly from: string;
  /** The name on their WhatsApp profile, when the payload carries it. */
  readonly name: string | null;
  /** When WhatsApp received it, in milliseconds. */
  readonly receivedAt: number;
  /** 'text', 'image', 'interactive' and so on. Only the text-bearing ones have text. */
  readonly type: string;
  /** What the person typed, for the message types that carry words. */
  readonly text: string | null;
}

/**
 * Whether the body is the one Meta signed. The header is `sha256=<hex>`; a
 * missing or malformed header is a refusal, never a pass.
 */
export function verifySignature(rawBody: Buffer | Uint8Array | string, header: string | undefined, appSecret: string): boolean {
  if (typeof header !== 'string' || appSecret === '') return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const presented = Buffer.from(match[1] as string, 'hex');
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(expected, presented);
}

/**
 * The challenge Meta asks for when the webhook is subscribed. Returns the string
 * to answer with, or null when the token does not match and the subscription
 * must be refused.
 */
export function verifyChallenge(query: URLSearchParams, verifyToken: string): string | null {
  const mode = query.get('hub.mode');
  const token = query.get('hub.verify_token');
  const challenge = query.get('hub.challenge');
  if (mode !== 'subscribe' || token === null || challenge === null || verifyToken === '') return null;
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(verifyToken, 'utf8');
  if (a.length !== b.length) return null;
  return timingSafeEqual(a, b) ? challenge : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function textOf(message: Record<string, unknown>): string | null {
  const text = record(message.text);
  if (typeof text?.body === 'string') return text.body;
  // A quick-reply button or a list pick arrives as its own type with the words
  // the person tapped; read those as the text they chose.
  const button = record(message.button);
  if (typeof button?.text === 'string') return button.text;
  const interactive = record(message.interactive);
  const reply = record(interactive?.button_reply) ?? record(interactive?.list_reply);
  if (typeof reply?.title === 'string') return reply.title;
  return null;
}

/**
 * Every message in a webhook body, in the order it arrived. Delivery statuses
 * and anything that is not a message are ignored: they are not something a
 * person said.
 */
export function parseInbound(payload: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  const body = record(payload);
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(record(entry)?.changes) ? (record(entry)?.changes as unknown[]) : [];
    for (const change of changes) {
      const value = record(record(change)?.value);
      if (value === null) continue;
      const names = new Map<string, string>();
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      for (const contact of contacts) {
        const row = record(contact);
        const waId = typeof row?.wa_id === 'string' ? row.wa_id : '';
        const profile = record(row?.profile);
        const name = typeof profile?.name === 'string' ? profile.name : '';
        if (waId !== '' && name !== '') names.set(waId, name);
      }
      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const message of messages) {
        const row = record(message);
        if (row === null) continue;
        const id = typeof row.id === 'string' ? row.id : '';
        const from = typeof row.from === 'string' ? row.from : '';
        if (id === '' || from === '') continue;
        const type = typeof row.type === 'string' ? row.type : 'unknown';
        const seconds = Number(row.timestamp);
        const receivedAt = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Date.now();
        out.push({
          id,
          from,
          name: names.get(from) ?? null,
          receivedAt,
          type,
          text: textOf(row),
        });
      }
    }
  }
  return out;
}
