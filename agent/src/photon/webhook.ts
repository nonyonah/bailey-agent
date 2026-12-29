/**
 * What Photon sends this service, and how we know it is really Photon.
 *
 * Photon signs every webhook with Standard Webhooks: HMAC-SHA256 over
 * `webhook-id.webhook-timestamp.rawBody`, keyed by the destination's `whsec_…`
 * secret, with the signature in `webhook-signature` as `v1,<base64>`. Nothing
 * in the body is trusted before that check, because the body decides whose
 * phone writes to a model that can place orders.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** How far a delivery's timestamp may be from our clock before it is refused. */
export const PHOTON_TIMESTAMP_TOLERANCE_SECONDS = 300;

export interface PhotonSignatureHeaders {
  readonly id: string | undefined;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

export interface PhotonInbound {
  /** Photon's message id (`pho_msg_…`); a redelivery carries the same id. */
  readonly id: string;
  /** The event id (`webhook-id`), the same on every retry of one delivery. */
  readonly eventId: string;
  /** `imessage`, `whatsapp`, `whatsapp_business`, … as Photon names it. */
  readonly platform: string;
  /** The conversation the reply goes back into. */
  readonly spaceId: string;
  /** Our agent's user id in that conversation (`receivedBy.id`). */
  readonly senderId: string;
  /** The person's handle: a phone number in E.164, or an iMessage email. */
  readonly from: string;
  /** A display name Photon carries for the sender, when it does. */
  readonly name: string | null;
  readonly receivedAt: number;
  /** `text`, `group`, `reaction`, … Only the text-bearing ones have text. */
  readonly type: string;
  readonly text: string | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function signingKey(secret: string): Buffer | null {
  const raw = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  if (raw === '') return null;
  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === 0 ? null : key;
  } catch {
    return null;
  }
}

/**
 * Whether the body is the one Photon signed. A missing or malformed header, a
 * stale timestamp or a signature that does not match is a refusal, never a pass.
 */
export function verifyPhotonSignature(
  rawBody: Buffer | Uint8Array | string,
  headers: PhotonSignatureHeaders,
  secret: string,
  now: number = Date.now(),
): boolean {
  const id = text(headers.id);
  const timestamp = text(headers.timestamp);
  const signature = text(headers.signature);
  if (id === '' || timestamp === '' || signature === '' || secret === '') return false;
  if (!/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(Math.floor(now / 1000) - seconds) > PHOTON_TIMESTAMP_TOLERANCE_SECONDS) return false;
  const key = signingKey(secret);
  if (key === null) return false;
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(rawBody).digest();
  for (const entry of signature.split(/\s+/)) {
    const comma = entry.indexOf(',');
    if (comma <= 0) continue;
    const version = entry.slice(0, comma);
    if (version !== 'v1') continue;
    let presented: Buffer;
    try {
      presented = Buffer.from(entry.slice(comma + 1), 'base64');
    } catch {
      continue;
    }
    if (presented.length === expected.length && timingSafeEqual(expected, presented)) return true;
  }
  return false;
}

function contentText(content: Record<string, unknown> | null): string | null {
  if (content === null) return null;
  const type = text(content.type);
  if (type === 'text') {
    const body = typeof content.text === 'string' ? content.text : '';
    return body === '' ? null : body;
  }
  if (type === 'group' && Array.isArray(content.parts)) {
    const parts = content.parts
      .map((part) => record(part))
      .filter((part): part is Record<string, unknown> => part !== null && text(part.type) === 'text')
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter((part) => part !== '');
    return parts.length === 0 ? null : parts.join('\n');
  }
  return null;
}

function timeOf(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * The platform key we file a person under. Anything else is not a channel we
 * answer, so its messages are refused rather than filed under a made-up alias.
 */
export function photonPlatform(value: string): string | null {
  const key = value.trim().toLowerCase();
  if (key === 'imessage') return 'imessage';
  if (key === 'whatsapp' || key === 'whatsapp_business') return 'whatsapp';
  return null;
}

/**
 * A handle as one canonical string: a phone number in strict E.164, or an
 * iMessage email in lower case. Anything else is refused.
 */
export function photonHandle(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const compact = trimmed.replace(/[\s\-().]/g, '');
  if (/^\+?\d{7,15}$/.test(compact)) {
    const e164 = compact.startsWith('+') ? compact : `+${compact}`;
    return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
  }
  if (/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

/**
 * Every person's message in a Photon event, in the order it arrived. Only
 * `message.received` carries something a person said; our own outbound
 * messages, reactions, attachments, group Spaces and anything without a
 * conversation are ignored.
 *
 * `expected.projectId` and `expected.senderId` pin the event to this project
 * and this agent user when the caller knows them.
 */
export function parsePhotonInbound(
  payload: unknown,
  eventId = '',
  now: number = Date.now(),
  expected: { readonly projectId?: string; readonly senderId?: string } = {},
): PhotonInbound[] {
  const body = record(payload);
  if (body === null) return [];
  if (text(body.type) !== 'message.received') return [];
  const data = record(body.data);
  if (expected.projectId !== undefined && text(data?.projectId) !== expected.projectId) return [];
  const message = record(data?.object);
  if (message === null) return [];
  const id = text(message.id);
  const platform = photonPlatform(text(message.platform));
  if (platform === null) return [];
  const space = record(message.space);
  // Only a one-to-one Space is answered: a group Space would show every
  // approval and identity link to everyone in it.
  if (text(space?.kind).toLowerCase() !== 'direct') return [];
  const spaceId = text(space?.id);
  const receivedBy = record(message.receivedBy);
  const senderId = text(receivedBy?.id);
  if (expected.senderId !== undefined && senderId !== expected.senderId) return [];
  const sentBy = record(message.sentBy);
  const from = photonHandle(text(sentBy?.handle));
  if (id === '' || spaceId === '' || senderId === '' || from === null) return [];
  // Our own reply can come back as a received event on some channels; it is
  // never something a person said.
  if (text(sentBy?.kind) === 'agent') return [];
  const content = record(message.content);
  const type = text(content?.type) || 'unknown';
  const bodyText = contentText(content);
  // A reaction, an attachment or a receipt is not something a person asked:
  // only text-bearing messages become turns.
  if (bodyText === null) return [];
  const timestamps = record(message.timestamps);
  const receivedAt = timeOf(timestamps?.receivedAt, timeOf(message.createdAt, timeOf(body.timestamp, now)));
  const name = text(sentBy?.displayName) || text(sentBy?.name) || null;
  return [
    {
      id,
      eventId: eventId || text(body.id),
      platform,
      spaceId,
      senderId,
      from,
      name,
      receivedAt,
      type,
      text: bodyText,
    },
  ];
}

/** The alias a Photon person is filed under: one account per platform and handle. */
export function photonAlias(message: Pick<PhotonInbound, 'platform' | 'from'>): string {
  const platform = photonPlatform(message.platform) ?? message.platform.trim().toLowerCase();
  const handle = photonHandle(message.from) ?? message.from.trim().toLowerCase();
  return `photon:${platform}:${handle}`;
}
