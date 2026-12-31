/**
 * What the WhatsApp service has to remember: who wrote, who they are, and what
 * has already been said.
 *
 * It lives in Postgres for the same reason the commerce state does — the host is
 * replaced at any moment — and the driver is the commerce package's own: a
 * postgres:// URL in a deployment, a PGlite file (or memory) in development and
 * tests, so the SQL exercised by a laptop test is the SQL the server runs.
 */
import { openDb, type Db } from '../../commerce/src/core/db.ts';
import type { ChatMessage } from './agent/llm.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wa_messages (
  message_id text PRIMARY KEY,
  wa_id text NOT NULL,
  received_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_people (
  wa_id text PRIMARY KEY,
  user_ref text NOT NULL,
  created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_sessions (
  wa_id text PRIMARY KEY,
  messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_inbound_at bigint,
  updated_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_links (
  token text PRIMARY KEY,
  url text NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint,
  opened_at bigint
);
`;

/**
 * The digits of the phone number a `wa_id` names, or NULL when the alias names
 * none. Mirrors `phoneIdentityKey` in identity.ts: a WhatsApp alias is digits
 * only, a Photon alias carries its handle after the platform (possibly written
 * with spaces, dashes, dots or a leading `+`), and the canonical `tel:+…` key
 * is filed as its own alias. Compared for exact equality, never as a suffix: a
 * shorter number cannot claim the aliases of a longer, different number.
 */
const phoneDigits = (column: string): string => `(
  CASE
    WHEN regexp_replace(
      CASE
        WHEN ${column} ~ '^photon:[^:]*:' THEN regexp_replace(${column}, '^photon:[^:]*:', '')
        WHEN ${column} LIKE 'tel:+%' THEN substring(${column} from 5)
        ELSE ${column}
      END, '[[:space:].()-]', '', 'g') ~ '^\\+?[0-9]{6,15}$'
    THEN regexp_replace(regexp_replace(
      CASE
        WHEN ${column} ~ '^photon:[^:]*:' THEN regexp_replace(${column}, '^photon:[^:]*:', '')
        WHEN ${column} LIKE 'tel:+%' THEN substring(${column} from 5)
        ELSE ${column}
      END, '[[:space:].()-]', '', 'g'), '^\\+', '')
    ELSE NULL
  END
)`;

export interface SessionRecord {
  readonly messages: readonly ChatMessage[];
  readonly lastInboundAt: number | null;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function messagesOf(value: unknown): ChatMessage[] {
  if (Array.isArray(value)) return value as ChatMessage[];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export class AgentStore {
  readonly #db: Db;

  private constructor(db: Db) {
    this.#db = db;
  }

  static async open(target: string, schema?: string): Promise<AgentStore> {
    const db = openDb(target, schema);
    await db.exec(SCHEMA);
    return new AgentStore(db);
  }

  async close(): Promise<void> {
    await this.#db.close();
  }

  /**
   * Claim one inbound message. True the first time WhatsApp's message id is
   * seen, false on a redelivery: the same message must not buy twice.
   */
  async claimMessage(messageId: string, waId: string, at: number): Promise<boolean> {
    const rows = await this.#db.query<{ message_id: string }>(
      `INSERT INTO wa_messages (message_id, wa_id, received_at) VALUES ($1, $2, $3)
       ON CONFLICT (message_id) DO NOTHING RETURNING message_id`,
      [messageId, waId, at],
    );
    return rows.length > 0;
  }

  async identity(waId: string): Promise<string | null> {
    const rows = await this.#db.query<{ user_ref: string }>('SELECT user_ref FROM wa_people WHERE wa_id = $1', [waId]);
    return rows[0]?.user_ref ?? null;
  }

  /**
   * The account an older alias for this phone number already belongs to, for a
   * person who wrote before the canonical `tel:` key was filed.
   */
  async identityByPhone(digits: string): Promise<string | null> {
    const rows = await this.#db.query<{ user_ref: string }>(
      `SELECT user_ref FROM wa_people
        WHERE ${phoneDigits('wa_id')} = $1
        ORDER BY created_at ASC LIMIT 1`,
      [digits],
    );
    return rows[0]?.user_ref ?? null;
  }

  /**
   * Every alias already filed for one phone number, oldest first, whichever
   * channel wrote it and however its handle was written.
   */
  async phoneAliases(digits: string): Promise<Array<{ waId: string; userRef: string; createdAt: number }>> {
    const rows = await this.#db.query<{ wa_id: string; user_ref: string; created_at: unknown }>(
      `SELECT wa_id, user_ref, created_at FROM wa_people
        WHERE ${phoneDigits('wa_id')} = $1
        ORDER BY created_at ASC`,
      [digits],
    );
    return rows.map((row) => ({ waId: row.wa_id, userRef: row.user_ref, createdAt: Number(row.created_at) }));
  }

  /** Point every alias filed for one phone number at one account. */
  async mergePhoneAliases(digits: string, userRef: string): Promise<number> {
    const rows = await this.#db.query<{ wa_id: string }>(
      `UPDATE wa_people SET user_ref = $2
        WHERE ${phoneDigits('wa_id')} = $1 AND user_ref <> $2
        RETURNING wa_id`,
      [digits, userRef],
    );
    return rows.length;
  }

  /** File a channel alias under an account. The first answer wins. */
  async linkIdentity(waId: string, userRef: string, at: number): Promise<string> {
    await this.#db.query(
      `INSERT INTO wa_people (wa_id, user_ref, created_at) VALUES ($1, $2, $3) ON CONFLICT (wa_id) DO NOTHING`,
      [waId, userRef, at],
    );
    const rows = await this.#db.query<{ user_ref: string }>('SELECT user_ref FROM wa_people WHERE wa_id = $1', [waId]);
    return rows[0]?.user_ref ?? userRef;
  }

  async session(waId: string): Promise<SessionRecord> {
    const rows = await this.#db.query<{ messages: unknown; last_inbound_at: unknown }>(
      'SELECT messages, last_inbound_at FROM wa_sessions WHERE wa_id = $1',
      [waId],
    );
    const row = rows[0];
    return { messages: row === undefined ? [] : messagesOf(row.messages), lastInboundAt: row === undefined ? null : toNumber(row.last_inbound_at) };
  }

  async saveSession(waId: string, messages: readonly ChatMessage[], at: number): Promise<void> {
    await this.#db.query(
      `INSERT INTO wa_sessions (wa_id, messages, last_inbound_at, updated_at) VALUES ($1, $2::jsonb, $3, $3)
       ON CONFLICT (wa_id) DO UPDATE SET messages = EXCLUDED.messages, updated_at = EXCLUDED.updated_at`,
      [waId, JSON.stringify(messages), at],
    );
  }

  /** Record that the person wrote, which is what opens the 24-hour window. */
  async touchInbound(waId: string, at: number): Promise<void> {
    await this.#db.query(
      `INSERT INTO wa_sessions (wa_id, messages, last_inbound_at, updated_at) VALUES ($1, '[]'::jsonb, $2, $2)
       ON CONFLICT (wa_id) DO UPDATE SET last_inbound_at = EXCLUDED.last_inbound_at`,
      [waId, at],
    );
  }

  async saveLink(input: { token: string; url: string; createdAt: number; expiresAt: number | null }): Promise<void> {
    await this.#db.query(
      `INSERT INTO wa_links (token, url, created_at, expires_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (token) DO UPDATE SET url = EXCLUDED.url, expires_at = EXCLUDED.expires_at`,
      [input.token, input.url, input.createdAt, input.expiresAt],
    );
  }

  /** Where a short-link token points, and whether it is still good. */
  async linkTarget(token: string, at: number): Promise<string | null> {
    const rows = await this.#db.query<{ url: string; expires_at: unknown }>(
      'SELECT url, expires_at FROM wa_links WHERE token = $1',
      [token],
    );
    const row = rows[0];
    if (row === undefined) return null;
    const expiresAt = toNumber(row.expires_at);
    if (expiresAt !== null && expiresAt <= at) return null;
    await this.#db.query('UPDATE wa_links SET opened_at = $2 WHERE token = $1 AND opened_at IS NULL', [token, at]);
    return row.url;
  }
}
