/**
 * Agentcard's webhooks, which are signed rather than keyed.
 *
 * Every delivery carries `AgentCard-Signature: t=<unix>,v1=<hex>`, an HMAC-SHA256
 * over the timestamp, a dot, and the raw request body, computed with the endpoint's
 * own secret. The body is verified as bytes: re-serializing the JSON changes the
 * signature, so this module never sees a parsed body first.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Events that arrive on a vault endpoint. Only the ones a card store can act on are listed. */
export type AgentcardEvent = {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: {
    vault_session_id?: string;
    user_id?: string;
    origin?: { client_id?: string | null } | null;
  };
};

/** Five minutes, the window both Agentcard SDKs enforce. Anything older is a replay. */
const MAX_SKEW_MS = 300_000;

export function verifyAgentcardSignature(
  raw: string,
  header: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header || !secret) return false;
  const parts = new Map<string, string>();
  for (const piece of header.split(',')) {
    const index = piece.indexOf('=');
    if (index === -1) continue;
    parts.set(piece.slice(0, index).trim(), piece.slice(index + 1).trim());
  }
  const timestamp = Number(parts.get('t') ?? '');
  const given = parts.get('v1') ?? '';
  if (!Number.isFinite(timestamp) || given.length === 0) return false;
  if (Math.abs(now - timestamp * 1000) > MAX_SKEW_MS) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseAgentcardEvent(raw: string): AgentcardEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const event = parsed as Partial<AgentcardEvent>;
  if (typeof event.id !== 'string' || event.id.length === 0) return null;
  if (typeof event.type !== 'string' || event.type.length === 0) return null;
  if (!event.data || typeof event.data !== 'object') return null;
  return {
    id: event.id,
    type: event.type,
    created: Number(event.created ?? 0),
    livemode: event.livemode === true,
    data: event.data,
  };
}

/**
 * Every endpoint of a mode receives every event of that mode. A sandbox and a
 * production backend on one company each read their own client id and acknowledge
 * the rest, so the other side's deliveries are not retried against us.
 */
export function eventNamesOurClient(event: AgentcardEvent, clientId: string | null): boolean {
  const origin = event.data.origin?.client_id ?? null;
  if (origin === null) return true;
  return clientId !== null && origin === clientId;
}
