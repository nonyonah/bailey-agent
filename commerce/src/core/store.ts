/**
 * Commerce state in SQLite, the same engine Bailey already runs: WAL, integer
 * units, one transaction per decision. Orders, reservations, usage events and
 * webhook deliveries live here; secrets do not.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CommerceError } from './errors.ts';
import { hashUserRef, newId } from './ids.ts';
import { compareMoney, parseMoney, type Currency, type Money } from './money.ts';
import { assertCaps, breached, WINDOWS, type Caps, type WindowName } from './limits.ts';
import { recordApproval, transition, type Approval, type Order, type OrderEvent, type OrderStatus } from './order.ts';
import type { QuoteTerms } from './merchant.ts';
import { SOURCES, usageEvent, type EventType, type Source, type UsageEvent } from './events.ts';

export interface Developer {
  readonly id: string;
  readonly name: string;
  readonly webhookUrl: string | null;
  readonly webhookSecretId: string | null;
  readonly testMode: boolean;
}

export interface CreatedDeveloper extends Developer {
  /** Returned once, at registration. Only its hash is stored. */
  readonly apiKey: string;
}

/** What a rail told the person to pay, kept so a webhook or a worker can settle it. */
export interface StoredPayment {
  readonly rail: 'paystack' | 'flutterwave' | 'bank_transfer';
  /** The processor's own reference for this instruction. */
  readonly reference: string;
  readonly bank: string | null;
  readonly accountName: string | null;
  readonly accountNumber: string | null;
  readonly amount: Money;
  readonly expiresAt: number | null;
  readonly createdAt: number;
}

export interface CreateOrderInput {
  readonly developerId: string;
  readonly merchant: string;
  readonly quoteId: string;
  readonly termsHash: string;
  readonly title: string;
  readonly quantity: number;
  readonly total: Money;
  readonly maxSpend: Money;
  readonly userRefHash: string;
  readonly idempotencyKey: string;
  /** The city and device the person shopped from, so a later run matches their session. */
  readonly city?: string;
  readonly device?: 'desktop' | 'mobile';
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS developers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
  webhook_url TEXT, webhook_secret_id TEXT, test_mode INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, developer_id TEXT NOT NULL REFERENCES developers(id), merchant TEXT NOT NULL,
  quote_id TEXT NOT NULL, terms_hash TEXT NOT NULL, title TEXT NOT NULL, quantity INTEGER NOT NULL,
  total_units INTEGER NOT NULL, currency TEXT NOT NULL, max_spend_units INTEGER NOT NULL,
  status TEXT NOT NULL, approval_challenge TEXT, approval_verified_at INTEGER, receipt TEXT,
  user_ref_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  payment TEXT, city TEXT NOT NULL DEFAULT 'Lagos', device TEXT NOT NULL DEFAULT 'desktop',
  checkout_url TEXT,
  UNIQUE(developer_id, idempotency_key));
CREATE TABLE IF NOT EXISTS reservations (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), developer_id TEXT NOT NULL, currency TEXT NOT NULL,
  units INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER);
CREATE INDEX IF NOT EXISTS reservations_window ON reservations(developer_id, currency, status, created_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, developer_id TEXT NOT NULL, source TEXT NOT NULL, end_user_hash TEXT NOT NULL,
  type TEXT NOT NULL, merchant TEXT NOT NULL, order_id TEXT, amount_units INTEGER, amount_currency TEXT,
  status TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_time ON events(developer_id, at);
CREATE TABLE IF NOT EXISTS merchant_credentials (
  merchant_id TEXT PRIMARY KEY, platform TEXT NOT NULL, store_url TEXT NOT NULL, ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), status TEXT NOT NULL, url TEXT NOT NULL,
  payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
  last_error TEXT, delivered_at INTEGER, UNIQUE(order_id, status));
CREATE TABLE IF NOT EXISTS stock_plans (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, symbol TEXT NOT NULL, usdc_units INTEGER NOT NULL,
  frequency TEXT NOT NULL, next_run_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  rule TEXT NOT NULL DEFAULT '{"kind":"always"}',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS stock_plans_due ON stock_plans(active, next_run_at);
CREATE TABLE IF NOT EXISTS stock_attempts (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, plan_id TEXT, symbol TEXT NOT NULL, usdc_units INTEGER NOT NULL,
  network TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL, tx_hash TEXT, tokens_atomic TEXT,
  at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS stock_attempts_user ON stock_attempts(user_ref_hash, at);
CREATE TABLE IF NOT EXISTS stock_quotes (
  symbol TEXT NOT NULL, price_micros INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS stock_quotes_symbol ON stock_quotes(symbol, at);
CREATE TABLE IF NOT EXISTS stock_positions (
  user_ref_hash TEXT NOT NULL, symbol TEXT NOT NULL, tokens_atomic TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_ref_hash, symbol));
`;

const ROW_ORDER =
  'id,developer_id,merchant,quote_id,terms_hash,title,quantity,total_units,currency,max_spend_units,status,' +
  'approval_challenge,approval_verified_at,receipt,user_ref_hash,created_at,updated_at,payment,city,device,checkout_url';

interface OrderRow {
  checkout_url: string | null;
  id: string;
  developer_id: string;
  merchant: string;
  quote_id: string;
  terms_hash: string;
  title: string;
  quantity: number;
  total_units: number;
  currency: Currency;
  max_spend_units: number;
  status: OrderStatus;
  approval_challenge: string | null;
  approval_verified_at: number | null;
  receipt: string | null;
  user_ref_hash: string;
  created_at: number;
  updated_at: number;
  payment: string | null;
  city: string;
  device: 'desktop' | 'mobile';
}

export interface StoredOrder extends Order {
  readonly userRefHash: string;
  readonly title: string;
  readonly quantity: number;
  readonly total: Money;
  readonly maxSpend: Money;
  readonly receipt: string | null;
  readonly payment: StoredPayment | null;
  readonly city: string;
  readonly device: 'desktop' | 'mobile';
  /** Where the browser order stopped: the merchant's own checkout page. */
  readonly checkoutUrl: string | null;
}

/** A repeating buy. `next_run_at` is the only thing the scheduler reads. */
export interface StockPlan {
  readonly id: string;
  readonly userRefHash: string;
  readonly symbol: string;
  /** USDC minor units; the currency never varies here. */
  readonly usdcUnits: number;
  readonly frequency: 'daily' | 'weekly';
  /** When the plan is willing to buy, kept as opaque text the signal reader parses. */
  readonly rule: string;
  readonly nextRunAt: number;
  readonly active: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** One buy, kept whether it worked or was refused, so a person can always ask why. */
export interface StockAttempt {
  readonly id: string;
  readonly userRefHash: string;
  readonly planId: string | null;
  readonly symbol: string;
  readonly usdcUnits: number;
  readonly network: 'sepolia' | 'mainnet';
  readonly outcome: 'bought' | 'refused' | 'failed' | 'skipped';
  readonly reason: string;
  readonly txHash: string | null;
  readonly tokensAtomic: string | null;
  readonly at: number;
}

interface StockPlanRow {
  id: string;
  user_ref_hash: string;
  symbol: string;
  usdc_units: number;
  frequency: string;
  rule: string | null;
  next_run_at: number;
  active: number;
  created_at: number;
  updated_at: number;
}

interface StockAttemptRow {
  id: string;
  user_ref_hash: string;
  plan_id: string | null;
  symbol: string;
  usdc_units: number;
  network: string;
  outcome: string;
  reason: string;
  tx_hash: string | null;
  tokens_atomic: string | null;
  at: number;
}

function toStockPlan(row: StockPlanRow): StockPlan {
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    symbol: row.symbol,
    usdcUnits: row.usdc_units,
    frequency: row.frequency === 'daily' ? 'daily' : 'weekly',
    rule: row.rule ?? '{"kind":"always"}',
    nextRunAt: row.next_run_at,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toStockAttempt(row: StockAttemptRow): StockAttempt {
  const outcome = row.outcome === 'bought' || row.outcome === 'refused' || row.outcome === 'skipped' ? row.outcome : 'failed';
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    planId: row.plan_id,
    symbol: row.symbol,
    usdcUnits: row.usdc_units,
    network: row.network === 'mainnet' ? 'mainnet' : 'sepolia',
    outcome,
    reason: row.reason,
    txHash: row.tx_hash,
    tokensAtomic: row.tokens_atomic,
    at: row.at,
  };
}

function toOrder(row: OrderRow): StoredOrder {
  const approval: Approval | null =
    row.approval_challenge && row.approval_verified_at
      ? { challengeId: row.approval_challenge, verifiedAt: row.approval_verified_at, termsHash: row.terms_hash }
      : null;
  return {
    id: row.id,
    developerId: row.developer_id,
    merchant: row.merchant,
    quoteId: row.quote_id,
    termsHash: row.terms_hash,
    status: row.status,
    approval,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    title: row.title,
    quantity: row.quantity,
    total: { currency: row.currency, units: row.total_units },
    maxSpend: { currency: row.currency, units: row.max_spend_units },
    receipt: row.receipt,
    userRefHash: row.user_ref_hash,
    payment: row.payment ? (JSON.parse(row.payment) as StoredPayment) : null,
    city: row.city,
    device: row.device,
    checkoutUrl: row.checkout_url ?? null,
  };
}

export class Store {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    this.#db.exec(SCHEMA);
    this.#migrate();
  }

  /**
   * Adds the columns a newer build needs to a database an older build made.
   * Additive only: no column is ever dropped or rewritten in place.
   */
  #migrate(): void {
    const present = new Set(
      (this.#db.prepare('PRAGMA table_info(orders)').all() as unknown as Array<{ name: string }>).map((column) => column.name),
    );
    const added: Array<[string, string]> = [
      ['payment', 'TEXT'],
      ['city', "TEXT NOT NULL DEFAULT 'Lagos'"],
      ['device', "TEXT NOT NULL DEFAULT 'desktop'"],
      ['checkout_url', 'TEXT'],
    ];
    for (const [name, definition] of added) {
      if (!present.has(name)) this.#db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
    }
    const planColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(stock_plans)').all() as unknown as Array<{ name: string }>).map((column) => column.name),
    );
    if (!planColumns.has('rule')) {
      this.#db.exec(`ALTER TABLE stock_plans ADD COLUMN rule TEXT NOT NULL DEFAULT '{"kind":"always"}'`);
    }
  }

  close(): void {
    this.#db.close();
  }

  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  registerDeveloper(input: {
    name: string;
    webhookUrl?: string | null;
    webhookSecretId?: string | null;
    testMode?: boolean;
    now?: number;
  }): CreatedDeveloper {
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      throw new CommerceError('invalid_input', 'developer name required');
    }
    if (input.webhookUrl && !/^https:\/\//.test(input.webhookUrl)) {
      throw new CommerceError('invalid_input', 'webhook url must be https');
    }
    const apiKey = `bc_live_${randomBytes(24).toString('base64url')}`;
    const id = newId('dev');
    const now = input.now ?? Date.now();
    this.#db
      .prepare(
        'INSERT INTO developers(id,name,key_hash,key_prefix,webhook_url,webhook_secret_id,test_mode,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, input.name.trim(), hashKey(apiKey), apiKey.slice(0, 14), input.webhookUrl ?? null, input.webhookSecretId ?? null, input.testMode === false ? 0 : 1, now);
    return {
      id,
      name: input.name.trim(),
      webhookUrl: input.webhookUrl ?? null,
      webhookSecretId: input.webhookSecretId ?? null,
      testMode: input.testMode !== false,
      apiKey,
    };
  }

  developerByKey(rawKey: string): Developer | null {
    if (typeof rawKey !== 'string' || rawKey.length < 20) return null;
    const row = this.#db
      .prepare('SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE key_hash=?')
      .get(hashKey(rawKey)) as { id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number } | undefined;
    if (!row) return null;
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: row.test_mode === 1 };
  }

  /** Units held and settled per rolling window, for one currency. */
  spend(developerId: string, currency: Currency, now = Date.now()): Array<{ window: WindowName; units: number }> {
    return WINDOWS.map(({ name, seconds }) => ({
      window: name,
      units: this.#used(developerId, currency, seconds, now),
    }));
  }

  #used(developerId: string, currency: Currency, seconds: number, now: number): number {
    const row = this.#db
      .prepare(
        "SELECT COALESCE(SUM(units),0) AS units FROM reservations WHERE developer_id=? AND currency=? AND status IN ('held','settled') AND created_at>?",
      )
      .get(developerId, currency, now - seconds * 1000) as { units: number };
    return row.units;
  }

  /**
   * Create an order and hold its ceiling in one transaction. The per-order cap,
   * the rolling windows and the idempotency key are all decided here.
   */
  /** Remember where a browser order stopped, so a later card step can reopen it. */
  setCheckoutUrl(orderId: string, url: string): void {
    this.#db.prepare('UPDATE orders SET checkout_url=?, updated_at=? WHERE id=?').run(url, Date.now(), orderId);
  }

  createOrder(input: CreateOrderInput, caps: Caps, now = Date.now()): StoredOrder {
    assertCaps(caps);
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 10) {
      throw new CommerceError('invalid_input', 'quantity must be a whole number from 1 to 10');
    }
    if (input.total.currency !== input.maxSpend.currency) {
      throw new CommerceError('invalid_input', 'max_spend currency must match the quote');
    }
    if (typeof input.idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(input.idempotencyKey)) {
      throw new CommerceError('invalid_input', 'idempotency key must be 1 to 100 url-safe characters');
    }
    if (compareMoney(input.total, input.maxSpend) > 0) {
      throw new CommerceError('spend_cap', 'the quote total is above the max_spend ceiling', {
        total: input.total,
        max_spend: input.maxSpend,
      });
    }
    if (compareMoney(input.maxSpend, caps.perOrder) > 0) {
      throw new CommerceError('spend_cap', 'max_spend is above the per-order cap', { cap: caps.perOrder });
    }

    return this.#tx(() => {
      const existing = this.#db
        .prepare(`SELECT ${ROW_ORDER} FROM orders WHERE developer_id=? AND idempotency_key=?`)
        .get(input.developerId, input.idempotencyKey) as OrderRow | undefined;
      if (existing) {
        if (existing.terms_hash !== input.termsHash
            || existing.max_spend_units !== input.maxSpend.units
            || existing.currency !== input.maxSpend.currency) {
          throw new CommerceError('conflict', 'this idempotency key already carries a different order');
        }
        return toOrder(existing);
      }
      const used = this.spend(input.developerId, input.maxSpend.currency, now);
      const window = breached(used, input.maxSpend, caps);
      if (window) {
        throw new CommerceError('spend_cap', `the ${window} spend cap would be exceeded`, { window, used });
      }
      const id = newId('ord');
      this.#db
        .prepare(
          `INSERT INTO orders(id,developer_id,merchant,quote_id,terms_hash,title,quantity,total_units,currency,
             max_spend_units,status,approval_challenge,approval_verified_at,receipt,user_ref_hash,idempotency_key,
             created_at,updated_at,city,device) VALUES(?,?,?,?,?,?,?,?,?,?,'quoted',NULL,NULL,NULL,?,?,?,?,?,?)`,
        )
        .run(
          id,
          input.developerId,
          input.merchant,
          input.quoteId,
          input.termsHash,
          input.title,
          input.quantity,
          input.total.units,
          input.total.currency,
          input.maxSpend.units,
          input.userRefHash,
          input.idempotencyKey,
          now,
          now,
          input.city ?? 'Lagos',
          input.device ?? 'desktop',
        );
      this.#db
        .prepare('INSERT INTO reservations(order_id,developer_id,currency,units,status,created_at) VALUES(?,?,?,?,?,?)')
        .run(id, input.developerId, input.maxSpend.currency, input.maxSpend.units, 'held', now);
      const row = this.#db.prepare(`SELECT ${ROW_ORDER} FROM orders WHERE id=?`).get(id) as unknown as OrderRow;
      return toOrder(row);
    });
  }

  order(developerId: string, id: string): StoredOrder {
    if (!/^ord_[0-9a-f]{24}$/.test(id)) throw new CommerceError('not_found', 'order not found');
    const row = this.#db
      .prepare(`SELECT ${ROW_ORDER} FROM orders WHERE id=? AND developer_id=?`)
      .get(id, developerId) as OrderRow | undefined;
    if (!row) throw new CommerceError('not_found', 'order not found');
    return toOrder(row);
  }

  orders(developerId: string, status?: OrderStatus, limit = 20): StoredOrder[] {
    const rows = status
      ? (this.#db
          .prepare(`SELECT ${ROW_ORDER} FROM orders WHERE developer_id=? AND status=? ORDER BY created_at DESC LIMIT ?`)
          .all(developerId, status, limit) as unknown as OrderRow[])
      : (this.#db
          .prepare(`SELECT ${ROW_ORDER} FROM orders WHERE developer_id=? ORDER BY created_at DESC LIMIT ?`)
          .all(developerId, limit) as unknown as OrderRow[]);
    return rows.map(toOrder);
  }

  /** Apply one state-machine event and settle or release its hold atomically. */
  /**
   * Keep the instruction a rail stated, once per order. A second, different
   * instruction would be two accounts to pay for one purchase, so it is refused.
   */
  recordPayment(developerId: string, id: string, payment: StoredPayment, now = Date.now()): StoredOrder {
    const order = this.order(developerId, id);
    if (order.status !== 'awaiting_user') {
      throw new CommerceError('conflict', `a ${order.status} order cannot take a payment instruction`);
    }
    if (order.payment) {
      if (order.payment.rail === payment.rail && order.payment.reference === payment.reference) return order;
      throw new CommerceError('conflict', 'this order already has a payment instruction');
    }
    this.#db
      .prepare('UPDATE orders SET payment=?, updated_at=? WHERE developer_id=? AND id=?')
      .run(JSON.stringify(payment), now, developerId, id);
    return this.order(developerId, id);
  }

  /**
   * Orders a worker may look at: approved, and waiting on the person to pay or on
   * the merchant to confirm. Oldest first, so nothing starves.
   */
  ordersToReconcile(limit = 20, statuses: readonly OrderStatus[] = ['awaiting_user', 'paid']): StoredOrder[] {
    const marks = statuses.map(() => '?').join(',');
    const rows = this.#db
      .prepare(
        `SELECT ${ROW_ORDER} FROM orders WHERE status IN (${marks}) AND approval_verified_at IS NOT NULL
           ORDER BY updated_at ASC LIMIT ?`,
      )
      .all(...statuses, limit) as unknown as OrderRow[];
    return rows.map(toOrder);
  }

  recordEvent(
    developerId: string,
    id: string,
    event: OrderEvent,
    options: { now?: number; approval?: Approval; receipt?: string } = {},
  ): StoredOrder {
    const now = options.now ?? Date.now();
    return this.#tx(() => {
      const current = this.order(developerId, id);
      const next = options.approval ? recordApproval(current, options.approval, now) : transition(current, event, now);

      this.#db
        .prepare(
          'UPDATE orders SET status=?, approval_challenge=?, approval_verified_at=?, receipt=?, updated_at=? WHERE id=? AND developer_id=?',
        )
        .run(
          next.status,
          next.approval?.challengeId ?? null,
          next.approval?.verifiedAt ?? null,
          options.receipt ?? current.receipt,
          now,
          id,
          developerId,
        );

      if (next.status === 'paid') {
        this.#db
          .prepare("UPDATE reservations SET units=?, status='settled', settled_at=? WHERE order_id=?")
          .run(next.total.units, now, id);
      }
      if (next.status === 'failed' || next.status === 'cancelled') {
        // A settled reservation is money that already left the account. Releasing
        // it would make the rolling spend understate what was actually spent.
        this.#db
          .prepare("UPDATE reservations SET status='released', settled_at=? WHERE order_id=? AND status='held'")
          .run(now, id);
      }
      return this.order(developerId, id);
    });
  }

  recordUsage(input: {
    developerId: string;
    source: Source;
    /** Either the raw reference (hash it) or an identity the order already holds. */
    userRef?: string;
    userRefHash?: string;
    type: EventType;
    merchant: string;
    orderId?: string | null;
    amount?: Money | null;
    status?: OrderStatus | null;
    now?: Date;
  }, salt: string): UsageEvent {
    const { userRef, ...rest } = input;
    const userRefHash = input.userRefHash ?? (userRef === undefined
      ? (() => { throw new CommerceError('invalid_input', 'an event needs a user reference or its hash'); })()
      : hashUserRef(userRef, salt));
    const event = usageEvent({ ...rest, userRefHash }, salt, input.now ?? new Date());
    this.#db
      .prepare(
        'INSERT INTO events(developer_id,source,end_user_hash,type,merchant,order_id,amount_units,amount_currency,status,at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        event.developer_id,
        event.source,
        event.end_user_hash,
        event.type,
        event.merchant,
        event.order_id,
        event.amount?.units ?? null,
        event.amount?.currency ?? null,
        event.status,
        Date.parse(event.timestamp),
      );
    return event;
  }

  events(developerId: string, limit = 50): UsageEvent[] {
    const rows = this.#db
      .prepare('SELECT * FROM events WHERE developer_id=? ORDER BY at DESC LIMIT ?')
      .all(developerId, limit) as Array<{
      developer_id: string;
      source: Source;
      end_user_hash: string;
      type: EventType;
      merchant: string;
      order_id: string | null;
      amount_units: number | null;
      amount_currency: Currency | null;
      status: OrderStatus | null;
      at: number;
    }>;
    return rows.map((row) => ({
      developer_id: row.developer_id,
      source: SOURCES.includes(row.source) ? row.source : 'rest',
      end_user_hash: row.end_user_hash,
      type: row.type,
      merchant: row.merchant,
      order_id: row.order_id,
      amount: row.amount_units && row.amount_currency ? { currency: row.amount_currency, units: row.amount_units } : null,
      status: row.status,
      timestamp: new Date(row.at).toISOString(),
    }));
  }

  /** Developers with at least one event in the window. */
  activeDevelopers(days = 30, now = Date.now()): number {
    const row = this.#db
      .prepare('SELECT COUNT(DISTINCT developer_id) AS n FROM events WHERE at>?')
      .get(now - days * 86_400_000) as { n: number };
    return row.n;
  }

  /** Distinct salted consumers per source, in the current rolling week or month. */
  consumers(source: Source | undefined, period: 'week' | 'month' = 'week', now = Date.now()): number {
    const since = now - (period === 'week' ? 604_800_000 : 2_592_000_000);
    const row = source
      ? (this.#db
          .prepare('SELECT COUNT(DISTINCT end_user_hash) AS n FROM events WHERE source=? AND at>?')
          .get(source, since) as { n: number })
      : (this.#db.prepare('SELECT COUNT(DISTINCT end_user_hash) AS n FROM events WHERE at>?').get(since) as { n: number });
    return row.n;
  }

  ordersByStatus(developerId?: string): Array<{ status: OrderStatus; count: number }> {
    const rows = developerId
      ? (this.#db.prepare('SELECT status, COUNT(*) AS count FROM orders WHERE developer_id=? GROUP BY status').all(developerId) as Array<{ status: OrderStatus; count: number }>)
      : (this.#db.prepare('SELECT status, COUNT(*) AS count FROM orders GROUP BY status').all() as Array<{ status: OrderStatus; count: number }>);
    return rows;
  }

  /** From a search event to a placed order, counted per stage. */
  funnel(developerId?: string): Array<{ stage: EventType; count: number }> {
    const stages: EventType[] = ['search', 'quote', 'order_created', 'approved', 'paid', 'placed'];
    return stages.map((stage) => {
      const row = developerId
        ? (this.#db.prepare('SELECT COUNT(*) AS n FROM events WHERE type=? AND developer_id=?').get(stage, developerId) as { n: number })
        : (this.#db.prepare('SELECT COUNT(*) AS n FROM events WHERE type=?').get(stage) as { n: number });
      return { stage, count: row.n };
    });
  }

  /** Placed orders over placed plus failed, per merchant. */
  merchantSuccessRate(): Array<{ merchant: string; placed: number; failed: number; rate: number }> {
    const rows = this.#db
      .prepare(
        "SELECT merchant, SUM(status='placed' OR status='shipped') AS placed, SUM(status='failed') AS failed FROM orders GROUP BY merchant",
      )
      .all() as Array<{ merchant: string; placed: number; failed: number }>;
    return rows.map((row) => ({
      merchant: row.merchant,
      placed: row.placed,
      failed: row.failed,
      rate: row.placed + row.failed === 0 ? 0 : Number((row.placed / (row.placed + row.failed)).toFixed(4)),
    }));
  }

  /**
   * The encrypted blob for one merchant. The store never sees the plaintext: it
   * keeps bytes that were encrypted under a key it does not have.
   */
  upsertMerchantCredential(
    row: { merchantId: string; platform: string; storeUrl: string; ciphertext: string },
    now = Date.now(),
  ): void {
    this.#db
      .prepare(
        `INSERT INTO merchant_credentials(merchant_id,platform,store_url,ciphertext,created_at,updated_at)
           VALUES(?,?,?,?,?,?)
           ON CONFLICT(merchant_id) DO UPDATE SET platform=excluded.platform, store_url=excluded.store_url,
             ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`,
      )
      .run(row.merchantId, row.platform, row.storeUrl, row.ciphertext, now, now);
  }

  merchantCredentialRow(
    merchantId: string,
  ): { merchantId: string; platform: string; storeUrl: string; ciphertext: string; updatedAt: number } | null {
    const row = this.#db
      .prepare('SELECT merchant_id,platform,store_url,ciphertext,updated_at FROM merchant_credentials WHERE merchant_id=?')
      .get(merchantId) as
      | { merchant_id: string; platform: string; store_url: string; ciphertext: string; updated_at: number }
      | undefined;
    if (!row) return null;
    return { merchantId: row.merchant_id, platform: row.platform, storeUrl: row.store_url, ciphertext: row.ciphertext, updatedAt: row.updated_at };
  }

  merchantCredentialRows(): Array<{ merchantId: string; platform: string; storeUrl: string; updatedAt: number }> {
    const rows = this.#db
      .prepare('SELECT merchant_id,platform,store_url,updated_at FROM merchant_credentials ORDER BY merchant_id')
      .all() as Array<{ merchant_id: string; platform: string; store_url: string; updated_at: number }>;
    return rows.map((row) => ({ merchantId: row.merchant_id, platform: row.platform, storeUrl: row.store_url, updatedAt: row.updated_at }));
  }

  deleteMerchantCredential(merchantId: string): boolean {
    const result = this.#db.prepare('DELETE FROM merchant_credentials WHERE merchant_id=?').run(merchantId);
    return Number(result.changes) > 0;
  }

  /** Null instead of a throw, for callers that are looking rather than demanding. */
  /** One order by id, without the caller's developer scope: an approval link is signed, not keyed. */
  orderByAnyDeveloper(id: string): StoredOrder | null {
    const row = this.#db.prepare(`SELECT ${ROW_ORDER} FROM orders WHERE id=?`).get(id) as unknown as OrderRow | undefined;
    return row ? toOrder(row) : null;
  }

  tryDeveloperById(id: string): Developer | null {
    if (typeof id !== 'string' || id.length === 0) return null;
    const row = this.#db
      .prepare('SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE id=?')
      .get(id) as { id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number } | undefined;
    if (!row) return null;
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: row.test_mode === 1 };
  }

  /** Where this developer's order.updated is delivered; empty text clears it. */
  setWebhookUrl(developerId: string, url: string | null): Developer {
    const trimmed = typeof url === 'string' ? url.trim() : '';
    if (trimmed !== '') {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new CommerceError('invalid_input', 'the webhook URL must be a valid https URL');
      }
      if (parsed.protocol !== 'https:') throw new CommerceError('invalid_input', 'the webhook URL must be https');
    }
    this.#db.prepare('UPDATE developers SET webhook_url=? WHERE id=?').run(trimmed === '' ? null : trimmed, developerId);
    return this.developerById(developerId);
  }

  /** Test mode is a developer-level switch: a rail still refuses a live key outright. */
  setTestMode(developerId: string, testMode: boolean): Developer {
    this.#db.prepare('UPDATE developers SET test_mode=? WHERE id=?').run(testMode ? 1 : 0, developerId);
    return this.developerById(developerId);
  }

  developerById(id: string): Developer {
    const row = this.#db
      .prepare('SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE id=?')
      .get(id) as { id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number } | undefined;
    if (!row) throw new CommerceError('unauthorized', 'unknown developer');
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: row.test_mode === 1 };
  }

  /** One quote's terms, as the API persists them before an order exists. */
  rememberQuote(developerId: string, quoteId: string, terms: QuoteTerms, now = Date.now()): void {
    this.#db
      .prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
      .run(`quote:${developerId}:${quoteId}`, JSON.stringify({ terms, expiresAt: terms.expiresAt, at: now }));
  }

  quote(developerId: string, quoteId: string, now = Date.now()): QuoteTerms {
    const row = this.#db.prepare('SELECT value FROM meta WHERE key=?').get(`quote:${developerId}:${quoteId}`) as { value: string } | undefined;
    if (!row) throw new CommerceError('not_found', 'quote not found; prepare a fresh quote');
    const parsed = JSON.parse(row.value) as { terms: QuoteTerms; expiresAt: number };
    if (parsed.expiresAt <= now) {
      this.#db.prepare('DELETE FROM meta WHERE key=?').run(`quote:${developerId}:${quoteId}`);
      throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
    }
    return parsed.terms;
  }

  /** Salted consumer hash, so a caller's user_ref never lands in storage. */
  userRefHash(userRef: string, salt: string): string {
    return hashUserRef(userRef, salt);
  }

  money(value: string, currency: Currency): Money {
    return parseMoney(value, currency);
  }

  /**
   * One delivery per order and status. A repeated status is a no-op, so a
   * replayed provider webhook cannot double-post to the developer.
   */
  enqueueDelivery(orderId: string, status: OrderStatus, url: string, payload: string, now = Date.now()): string {
    const existing = this.#db
      .prepare('SELECT id FROM deliveries WHERE order_id=? AND status=?')
      .get(orderId, status) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = `evt_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    this.#db
      .prepare('INSERT INTO deliveries(id,order_id,status,url,payload,attempts,next_attempt_at) VALUES(?,?,?,?,?,0,?)')
      .run(id, orderId, status, url, payload, now);
    return id;
  }

  pendingDeliveries(now = Date.now(), limit = 20): Array<{
    id: string;
    url: string;
    payload: string;
    attempts: number;
    developerId: string;
    webhookSecretId: string | null;
  }> {
    const rows = this.#db
      .prepare(
        `SELECT d.id, d.url, d.payload, d.attempts, o.developer_id, dev.webhook_secret_id
         FROM deliveries d JOIN orders o ON o.id=d.order_id LEFT JOIN developers dev ON dev.id=o.developer_id
         WHERE d.delivered_at IS NULL AND d.next_attempt_at<=? ORDER BY d.next_attempt_at LIMIT ?`,
      )
      .all(now, limit) as Array<{
      id: string;
      url: string;
      payload: string;
      attempts: number;
      developer_id: string;
      webhook_secret_id: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      payload: row.payload,
      attempts: row.attempts,
      developerId: row.developer_id,
      webhookSecretId: row.webhook_secret_id,
    }));
  }

  markDelivered(id: string, now = Date.now()): void {
    this.#db.prepare('UPDATE deliveries SET delivered_at=?, last_error=NULL WHERE id=?').run(now, id);
  }

  /** Retry later, or stop for good when the developer's endpoint is gone. */
  markUndelivered(id: string, reason: string, nextAttemptAt: number | null): void {
    if (nextAttemptAt === null) {
      this.#db.prepare('UPDATE deliveries SET next_attempt_at=?, last_error=? WHERE id=?').run(Number.MAX_SAFE_INTEGER, reason, id);
      return;
    }
    this.#db
      .prepare('UPDATE deliveries SET attempts=attempts+1, next_attempt_at=?, last_error=? WHERE id=?')
      .run(nextAttemptAt, reason, id);
  }

  deliveryFor(orderId: string, status: OrderStatus): { attempts: number; deliveredAt: number | null; lastError: string | null } | null {
    const row = this.#db
      .prepare('SELECT attempts,delivered_at,last_error FROM deliveries WHERE order_id=? AND status=?')
      .get(orderId, status) as { attempts: number; delivered_at: number | null; last_error: string | null } | undefined;
    return row ? { attempts: row.attempts, deliveredAt: row.delivered_at, lastError: row.last_error } : null;
  }

  // Stock DCA. One table per question: what repeats, what happened, what is held.

  createStockPlan(input: {
    userRefHash: string;
    symbol: string;
    usdcUnits: number;
    frequency: 'daily' | 'weekly';
    rule?: string;
    nextRunAt: number;
    approved?: boolean;
    now?: number;
  }): StockPlan {
    if (!Number.isSafeInteger(input.usdcUnits) || input.usdcUnits <= 0) {
      throw new CommerceError('invalid_input', 'a plan needs a positive USDC amount');
    }
    const at = input.now ?? Date.now();
    const id = newId('pln');
    this.#db
      .prepare(
        `INSERT INTO stock_plans(id,user_ref_hash,symbol,usdc_units,frequency,rule,next_run_at,active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, input.userRefHash, input.symbol, input.usdcUnits, input.frequency,
           input.rule ?? '{"kind":"always"}', input.nextRunAt, input.approved === false ? 0 : 1, at, at);
    return toStockPlan(this.#db.prepare('SELECT * FROM stock_plans WHERE id=?').get(id) as unknown as StockPlanRow);
  }

  stockPlan(id: string): StockPlan {
    const row = this.#db.prepare('SELECT * FROM stock_plans WHERE id=?').get(id) as unknown as StockPlanRow | undefined;
    if (!row) throw new CommerceError('not_found', 'no such stock plan');
    return toStockPlan(row);
  }

  stockPlans(userRefHash: string, options: { activeOnly?: boolean } = {}): StockPlan[] {
    const clauses = ['user_ref_hash=?'];
    if (options.activeOnly) clauses.push('active=1');
    return (this.#db
      .prepare(`SELECT * FROM stock_plans WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
      .all(userRefHash) as unknown as StockPlanRow[]).map(toStockPlan);
  }

  /** Due plans, oldest first. An inactive plan is never returned. */
  stockPlansDue(now = Date.now(), limit = 20): StockPlan[] {
    return (this.#db
      .prepare('SELECT * FROM stock_plans WHERE active=1 AND next_run_at<=? ORDER BY next_run_at LIMIT ?')
      .all(now, limit) as unknown as StockPlanRow[]).map(toStockPlan);
  }

  updateStockPlan(id: string, change: { nextRunAt?: number; active?: boolean; symbol?: string; usdcUnits?: number; frequency?: 'daily' | 'weekly'; rule?: string }, now = Date.now()): StockPlan {
    const plan = this.stockPlan(id);
    const next = {
      symbol: change.symbol ?? plan.symbol,
      usdcUnits: change.usdcUnits ?? plan.usdcUnits,
      frequency: change.frequency ?? plan.frequency,
      rule: change.rule ?? plan.rule,
      nextRunAt: change.nextRunAt ?? plan.nextRunAt,
      active: change.active === undefined ? plan.active : change.active,
    };
    this.#db
      .prepare('UPDATE stock_plans SET symbol=?,usdc_units=?,frequency=?,rule=?,next_run_at=?,active=?,updated_at=? WHERE id=?')
      .run(next.symbol, next.usdcUnits, next.frequency, next.rule, next.nextRunAt, next.active ? 1 : 0, now, id);
    return this.stockPlan(id);
  }

  /** Every symbol an active plan is watching, so their prices keep a history. */
  stockPlanSymbols(): string[] {
    return (this.#db
      .prepare('SELECT DISTINCT symbol FROM stock_plans WHERE active=1 ORDER BY symbol')
      .all() as Array<{ symbol: string }>).map((row) => row.symbol);
  }

  recordStockQuote(symbol: string, priceMicros: number, now = Date.now()): void {
    if (!Number.isSafeInteger(priceMicros) || priceMicros <= 0) {
      throw new CommerceError('invalid_input', 'a price must be a positive whole number of micro USDC');
    }
    this.#db.prepare('INSERT INTO stock_quotes(symbol,price_micros,at) VALUES(?,?,?)').run(symbol, priceMicros, now);
  }

  /** The average and count a dip rule judges on, over the window it asked for. */
  stockQuoteStats(symbol: string, since: number): { average: number | null; count: number } {
    const row = this.#db
      .prepare('SELECT AVG(price_micros) AS average, COUNT(*) AS count FROM stock_quotes WHERE symbol=? AND at>=?')
      .get(symbol, since) as { average: number | null; count: number };
    return { average: row.average === null ? null : Math.round(row.average), count: Number(row.count) };
  }

  latestStockQuote(symbol: string): { priceMicros: number; at: number } | null {
    const row = this.#db
      .prepare('SELECT price_micros,at FROM stock_quotes WHERE symbol=? ORDER BY at DESC LIMIT 1')
      .get(symbol) as { price_micros: number; at: number } | undefined;
    return row ? { priceMicros: row.price_micros, at: row.at } : null;
  }

  pruneStockQuotes(before: number): void {
    this.#db.prepare('DELETE FROM stock_quotes WHERE at<?').run(before);
  }

  /** What each held symbol cost, from the buys that filled, for a portfolio answer. */
  stockCostBySymbol(userRefHash: string): Array<{ symbol: string; usdcUnits: number }> {
    return (this.#db
      .prepare("SELECT symbol, SUM(usdc_units) AS units FROM stock_attempts WHERE user_ref_hash=? AND outcome='bought' GROUP BY symbol ORDER BY symbol")
      .all(userRefHash) as Array<{ symbol: string; units: number }>)
      .map((row) => ({ symbol: row.symbol, usdcUnits: Number(row.units ?? 0) }));
  }

  recordStockAttempt(input: {
    userRefHash: string;
    planId?: string | null;
    symbol: string;
    usdcUnits: number;
    network: 'sepolia' | 'mainnet';
    outcome: 'bought' | 'refused' | 'failed' | 'skipped';
    reason: string;
    txHash?: string | null;
    tokensAtomic?: string | null;
    now?: number;
  }): StockAttempt {
    const id = newId('att');
    const at = input.now ?? Date.now();
    this.#db
      .prepare(
        `INSERT INTO stock_attempts(id,user_ref_hash,plan_id,symbol,usdc_units,network,outcome,reason,tx_hash,tokens_atomic,at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, input.userRefHash, input.planId ?? null, input.symbol, input.usdcUnits, input.network,
           input.outcome, input.reason, input.txHash ?? null, input.tokensAtomic ?? null, at);
    return toStockAttempt(this.#db.prepare('SELECT * FROM stock_attempts WHERE id=?').get(id) as unknown as StockAttemptRow);
  }

  stockAttempts(userRefHash: string, limit = 20): StockAttempt[] {
    return (this.#db
      .prepare('SELECT * FROM stock_attempts WHERE user_ref_hash=? ORDER BY at DESC LIMIT ?')
      .all(userRefHash, limit) as unknown as StockAttemptRow[]).map(toStockAttempt);
  }

  /** What a user has actually bought in the rolling week, refusals excluded. */
  stockSpentSince(userRefHash: string, since: number): number {
    const row = this.#db
      .prepare("SELECT COALESCE(SUM(usdc_units),0) AS units FROM stock_attempts WHERE user_ref_hash=? AND outcome='bought' AND at>=?")
      .get(userRefHash, since) as { units: number } | undefined;
    return Number(row?.units ?? 0);
  }

  addStockPosition(userRefHash: string, symbol: string, tokensAtomic: string, now = Date.now()): void {
    const existing = this.#db
      .prepare('SELECT tokens_atomic FROM stock_positions WHERE user_ref_hash=? AND symbol=?')
      .get(userRefHash, symbol) as { tokens_atomic: string } | undefined;
    let total: bigint;
    try {
      total = BigInt(existing?.tokens_atomic ?? '0') + BigInt(tokensAtomic);
    } catch {
      throw new CommerceError('invalid_input', 'token amounts must be whole atomic units');
    }
    this.#db
      .prepare('INSERT INTO stock_positions(user_ref_hash,symbol,tokens_atomic,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_ref_hash,symbol) DO UPDATE SET tokens_atomic=excluded.tokens_atomic, updated_at=excluded.updated_at')
      .run(userRefHash, symbol, total.toString(), now);
  }

  stockPositions(userRefHash: string): Array<{ symbol: string; tokensAtomic: string; updatedAt: number }> {
    return (this.#db
      .prepare('SELECT symbol,tokens_atomic,updated_at FROM stock_positions WHERE user_ref_hash=? ORDER BY symbol')
      .all(userRefHash) as Array<{ symbol: string; tokens_atomic: string; updated_at: number }>)
      .map((row) => ({ symbol: row.symbol, tokensAtomic: row.tokens_atomic, updatedAt: row.updated_at }));
  }
}

function hashKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('base64url');
}
