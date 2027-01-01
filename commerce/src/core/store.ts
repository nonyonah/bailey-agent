/**
 * Commerce state in Postgres, because the server can be replaced at any moment:
 * a free host that scales to zero throws its filesystem away between messages.
 *
 * The shape is Bailey's own: integer minor units, one transaction per decision,
 * orders, reservations, usage events and webhook deliveries; secrets do not live
 * here. Every read is explicit about its columns, and every amount is converted
 * back to a JS number at the edge, because Postgres hands back 64-bit integers as
 * text and a string amount is how money bugs start.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { openDb, type Db } from './db.ts';
import { CommerceError } from './errors.ts';
import { hashUserRef, newId } from './ids.ts';
import { compareMoney, convertMoney, formatMoney, isCurrency, parseMoney, type Currency, type Money } from './money.ts';
import { assertCaps, breachOf, ngnPerUsd, WINDOWS, type Caps, type WindowName } from './limits.ts';
import { recordApproval, transition, type Approval, type Order, type OrderEvent, type OrderStatus } from './order.ts';
import type { QuoteTerms } from './merchant.ts';
import { SOURCES, usageEvent, type EventType, type Source, type UsageEvent } from './events.ts';
import { paymentWatchUrl } from '../payments/pagewatch.ts';
import { observationIntervalMs } from '../jobs/interval.ts';

/**
 * How long an order waits on a person before it is ended and its hold released.
 * A vault approval link works for 15 minutes and a transfer instruction for 30,
 * so two hours of silence means nothing will pay this order.
 */
const UNPAID_ORDER_TTL_MS = 2 * 60 * 60_000;
/** A card order waiting on the person's passkey keeps the day its approval link lives. */
const APPROVAL_PENDING_TTL_MS = 24 * 60 * 60_000;
/** Why an unpaid order that ran out of time was closed. */
export const EXPIRED_ORDER_REASON = 'the order waited too long for payment and was closed; nothing was charged';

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

/** A payout this platform sent to a merchant's account, kept so it can be verified. */
export interface StoredPayout {
  readonly rail: 'paystack' | 'flutterwave';
  readonly reference: string;
  /** The processor's own id for the transfer, when it stated one. */
  readonly id: string | null;
  readonly bank: string;
  readonly accountNumber: string;
  readonly accountName: string | null;
  readonly amount: Money;
  readonly status: 'pending' | 'paid' | 'failed';
  /** True when the processor holds the transfer until somebody gives a code. */
  readonly needsOtp: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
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
  /** True when the person pays the merchant on the merchant's own page. */
  readonly selfPays?: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS developers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
  webhook_url TEXT, webhook_secret_id TEXT, test_mode INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, developer_id TEXT NOT NULL REFERENCES developers(id), merchant TEXT NOT NULL,
  quote_id TEXT NOT NULL, terms_hash TEXT NOT NULL, title TEXT NOT NULL, quantity INTEGER NOT NULL,
  total_units BIGINT NOT NULL, currency TEXT NOT NULL, max_spend_units BIGINT NOT NULL,
  status TEXT NOT NULL, approval_challenge TEXT, approval_verified_at BIGINT, approval_terms_hash TEXT, receipt TEXT,
  user_ref_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  payment TEXT, payout TEXT, failure_reason TEXT, city TEXT NOT NULL DEFAULT 'Lagos', device TEXT NOT NULL DEFAULT 'desktop',
  checkout_url TEXT, merchant_order_ref TEXT, status_url TEXT, observed_at BIGINT,
  self_pays BOOLEAN NOT NULL DEFAULT FALSE, card_payment TEXT, vault_payment TEXT, card_intent TEXT,
  UNIQUE(developer_id, idempotency_key));
CREATE TABLE IF NOT EXISTS order_leases (
  order_id TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL DEFAULT '', lease_until BIGINT NOT NULL, PRIMARY KEY(order_id, kind));
CREATE TABLE IF NOT EXISTS reservations (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), developer_id TEXT NOT NULL, currency TEXT NOT NULL,
  units BIGINT NOT NULL, status TEXT NOT NULL, created_at BIGINT NOT NULL, settled_at BIGINT);
CREATE INDEX IF NOT EXISTS reservations_window ON reservations(developer_id, currency, status, created_at);
CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY, developer_id TEXT NOT NULL, source TEXT NOT NULL, end_user_hash TEXT NOT NULL,
  type TEXT NOT NULL, merchant TEXT NOT NULL, order_id TEXT, amount_units BIGINT, amount_currency TEXT,
  status TEXT, at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS events_time ON events(developer_id, at);
CREATE TABLE IF NOT EXISTS merchant_credentials (
  merchant_id TEXT PRIMARY KEY, platform TEXT NOT NULL, store_url TEXT NOT NULL, ciphertext TEXT NOT NULL,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), status TEXT NOT NULL, url TEXT NOT NULL,
  payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at BIGINT NOT NULL,
  last_error TEXT, delivered_at BIGINT, UNIQUE(order_id, status));
CREATE TABLE IF NOT EXISTS stock_plans (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, symbol TEXT NOT NULL, usdc_units BIGINT NOT NULL,
  frequency TEXT NOT NULL, next_run_at BIGINT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  rule TEXT NOT NULL DEFAULT '{"kind":"always"}', chain TEXT NOT NULL DEFAULT 'base',
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS stock_plans_due ON stock_plans(active, next_run_at);
CREATE TABLE IF NOT EXISTS stock_attempts (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, plan_id TEXT, symbol TEXT NOT NULL, usdc_units BIGINT NOT NULL,
  network TEXT NOT NULL, chain TEXT NOT NULL DEFAULT 'base', outcome TEXT NOT NULL, reason TEXT NOT NULL,
  tx_hash TEXT, tokens_atomic TEXT, at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS stock_attempts_user ON stock_attempts(user_ref_hash, at);
CREATE TABLE IF NOT EXISTS stock_transfers (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, chain TEXT NOT NULL, asset TEXT NOT NULL,
  to_address TEXT NOT NULL, amount TEXT NOT NULL, amount_units TEXT NOT NULL, network TEXT NOT NULL,
  symbol TEXT NOT NULL, tx_hash TEXT, explorer TEXT, outcome TEXT NOT NULL, reason TEXT, at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS stock_transfers_user ON stock_transfers(user_ref_hash, at);
CREATE TABLE IF NOT EXISTS stock_quotes (
  symbol TEXT NOT NULL, price_micros BIGINT NOT NULL, at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS stock_quotes_symbol ON stock_quotes(symbol, at);
CREATE TABLE IF NOT EXISTS stock_wallets (
  user_ref_hash TEXT NOT NULL, chain TEXT NOT NULL, wallet_id TEXT NOT NULL, address TEXT NOT NULL,
  created_at BIGINT NOT NULL, PRIMARY KEY(user_ref_hash, chain));
CREATE TABLE IF NOT EXISTS stock_positions (
  user_ref_hash TEXT NOT NULL, symbol TEXT NOT NULL, tokens_atomic TEXT NOT NULL, updated_at BIGINT NOT NULL,
  PRIMARY KEY(user_ref_hash, symbol));
CREATE TABLE IF NOT EXISTS stock_passkeys (
  user_ref_hash TEXT NOT NULL, rp_id TEXT NOT NULL DEFAULT '', credential_id TEXT NOT NULL, public_key BYTEA NOT NULL,
  counter BIGINT NOT NULL, transports TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY(user_ref_hash, rp_id));
CREATE TABLE IF NOT EXISTS stock_challenges (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, kind TEXT NOT NULL, challenge TEXT NOT NULL,
  subject TEXT, expires_at BIGINT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS stock_passkey_resets (
  user_ref_hash TEXT NOT NULL, rp_id TEXT NOT NULL, authorized_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL, used_at BIGINT, link_hash TEXT, PRIMARY KEY(user_ref_hash, rp_id));
CREATE TABLE IF NOT EXISTS stock_send_approvals (
  user_ref_hash TEXT NOT NULL, terms_hash TEXT NOT NULL, approved_at BIGINT NOT NULL, used_at BIGINT,
  PRIMARY KEY(user_ref_hash, terms_hash));
CREATE TABLE IF NOT EXISTS stock_limits (
  user_ref_hash TEXT PRIMARY KEY, buy_per_usd TEXT NOT NULL, buy_weekly_usd TEXT NOT NULL,
  send_usdc TEXT NOT NULL, shop_per_order TEXT NOT NULL DEFAULT '50000.00',
  send_eth TEXT NOT NULL, send_sol TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'NGN', updated_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS browser_sessions (
  user_id TEXT PRIMARY KEY, city TEXT NOT NULL, device TEXT NOT NULL,
  iv TEXT NOT NULL, tag TEXT NOT NULL, data TEXT NOT NULL,
  saved_at BIGINT NOT NULL, expires_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_connections (
  user_ref_hash TEXT NOT NULL, provider TEXT NOT NULL,
  iv TEXT NOT NULL, tag TEXT NOT NULL, data TEXT NOT NULL,
  saved_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
  PRIMARY KEY(user_ref_hash, provider));
CREATE TABLE IF NOT EXISTS vault_sessions (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, status TEXT NOT NULL,
  test_mode INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
  linked_at BIGINT, user_id TEXT);
CREATE INDEX IF NOT EXISTS vault_sessions_owner ON vault_sessions(user_ref_hash, created_at);
CREATE TABLE IF NOT EXISTS vault_users (
  user_ref_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, test_mode INTEGER NOT NULL DEFAULT 0,
  linked_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS vault_card_limits (
  user_ref_hash TEXT PRIMARY KEY, per_day TEXT NOT NULL, preset TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '', updated_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS crossmint_cards (
  user_ref_hash TEXT PRIMARY KEY, payment_method_id TEXT NOT NULL, linked_at BIGINT NOT NULL,
  email TEXT, country_code TEXT);
CREATE TABLE IF NOT EXISTS crossmint_payment_methods (
  user_ref_hash TEXT NOT NULL, payment_method_id TEXT NOT NULL, linked_at BIGINT NOT NULL,
  brand TEXT, last4 TEXT, exp_month INTEGER, exp_year INTEGER,
  PRIMARY KEY (user_ref_hash, payment_method_id));
CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, received_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS repeat_grants (
  id TEXT PRIMARY KEY, user_ref_hash TEXT NOT NULL, merchant TEXT NOT NULL, item_id TEXT NOT NULL,
  title TEXT NOT NULL, quantity INTEGER NOT NULL, max_per_order_units BIGINT NOT NULL, currency TEXT NOT NULL,
  max_runs INTEGER NOT NULL, runs_used INTEGER NOT NULL DEFAULT 0, terms_hash TEXT NOT NULL,
  status TEXT NOT NULL, approved_at BIGINT, approval_challenge TEXT,
  created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked_at BIGINT);
CREATE INDEX IF NOT EXISTS repeat_grants_user ON repeat_grants(user_ref_hash, created_at);
CREATE TABLE IF NOT EXISTS user_locations (
  user_ref_hash TEXT PRIMARY KEY, country TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '', area TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL);
`;

const ROW_ORDER =
  'id,developer_id,merchant,quote_id,terms_hash,title,quantity,total_units,currency,max_spend_units,status,' +
  'approval_challenge,approval_verified_at,approval_terms_hash,receipt,user_ref_hash,created_at,updated_at,payment,city,device,checkout_url,' +
  'merchant_order_ref,status_url,observed_at,self_pays,payout,failure_reason,card_payment,vault_payment,card_intent';

interface OrderRow {
  checkout_url: string | null;
  merchant_order_ref: string | null;
  status_url: string | null;
  self_pays: boolean | number;
  card_payment: string | null;
  vault_payment: string | null;
  card_intent: string | null;
  id: string;
  developer_id: string;
  merchant: string;
  quote_id: string;
  terms_hash: string;
  title: string;
  quantity: number;
  total_units: string | number;
  currency: Currency;
  max_spend_units: string | number;
  status: OrderStatus;
  approval_challenge: string | null;
  approval_verified_at: string | number | null;
  approval_terms_hash: string | null;
  receipt: string | null;
  user_ref_hash: string;
  created_at: string | number;
  updated_at: string | number;
  payment: string | null;
  payout: string | null;
  failure_reason: string | null;
  city: string;
  device: 'desktop' | 'mobile';
  observed_at: string | number | null;
}

export interface StoredOrder extends Order {
  readonly userRefHash: string;
  readonly title: string;
  readonly quantity: number;
  readonly total: Money;
  readonly maxSpend: Money;
  readonly receipt: string | null;
  readonly payment: StoredPayment | null;
  /** The payout sent to a merchant's account, once one was sent. */
  readonly payout: StoredPayout | null;
  /** Why this order failed or was cancelled, when the reason is known. */
  readonly failureReason: string | null;
  readonly city: string;
  readonly device: 'desktop' | 'mobile';
  /** Where the browser order stopped: the merchant's own checkout page. */
  readonly checkoutUrl: string | null;
  /** The number the store gave the order it created, once its checkout was placed. */
  readonly merchantOrderRef: string | null;
  /** Where that order can be watched later without signing in. */
  readonly statusUrl: string | null;
  /** When the store's page was last read for this order. */
  readonly observedAt: number | null;
  /** Where the card payment run for this order stands, kept across a restart. */
  readonly cardPayment?: Record<string, unknown> | null;
  /** Where the vault card payment run for this order stands, kept across a restart. */
  readonly vaultPayment?: Record<string, unknown> | null;
  /** The one card allowance minted for this order, kept so a retry resumes it. */
  readonly cardIntent?: CardIntent | null;
}

/** The card allowance an order was prepared with: one per order, never replaced by a second. */
export interface CardIntent {
  readonly intentId: string;
  readonly total: Money;
  readonly at: number;
}

/** The two chains a stock buy can settle on. */
export type StockChain = 'base' | 'solana';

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
  /** Which rail fills it: Coinbase's tokens on Base, or Jupiter's on Solana. */
  readonly chain: StockChain;
  readonly nextRunAt: number;
  readonly active: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * A person's explicit permission for their agent to repeat one purchase.
 *
 * It exists only after the person approved its exact terms with their passkey;
 * the agent can ask for one and spend it, never approve it. Every repeat order
 * counts against maxRuns, and it stops at its expiry or when it is revoked.
 */
/** Where a person is: the country and city they named, plus any street or area. */
export interface UserLocation {
  readonly country: string;
  readonly city: string;
  readonly state: string;
  readonly area: string;
  readonly address: string;
}

export interface RepeatGrant {
  readonly id: string;
  readonly userRefHash: string;
  readonly merchant: string;
  readonly itemId: string;
  readonly title: string;
  /** The most of the item one repeat order may carry. */
  readonly quantity: number;
  /** The ceiling for one repeat order, in the quote's currency. */
  readonly maxPerOrderUnits: number;
  readonly currency: string;
  readonly maxRuns: number;
  readonly runsUsed: number;
  readonly termsHash: string;
  readonly status: 'pending_approval' | 'active' | 'revoked';
  readonly approvedAt: number | null;
  readonly approvalChallenge: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

interface RepeatGrantRow {
  id: string;
  user_ref_hash: string;
  merchant: string;
  item_id: string;
  title: string;
  quantity: number | string;
  max_per_order_units: number | string;
  currency: string;
  max_runs: number | string;
  runs_used: number | string;
  terms_hash: string;
  status: string;
  approved_at: number | string | null;
  approval_challenge: string | null;
  created_at: number | string;
  expires_at: number | string;
  revoked_at: number | string | null;
}

/** One buy, kept whether it worked or was refused, so a person can always ask why. */
export interface StoredPasskey {
  credentialId: string;
  publicKey: Buffer;
  counter: number;
  transports: string[];
  createdAt: number;
  /** The WebAuthn RP ID (the site the passkey was made on). Empty for one saved before domains were recorded. */
  rpId: string;
}

interface PasskeyRow {
  credential_id: string;
  public_key: Uint8Array | string;
  counter: string | number;
  transports: string;
  created_at: string | number;
  rp_id: string;
}

const PASSKEY_COLUMNS = 'credential_id,public_key,counter,transports,created_at,rp_id';

function toPasskey(row: PasskeyRow): StoredPasskey {
  const key = typeof row.public_key === 'string' ? Buffer.from(row.public_key, 'base64') : Buffer.from(row.public_key);
  return {
    credentialId: row.credential_id,
    publicKey: key,
    counter: num(row.counter),
    transports: row.transports.split(',').filter((entry) => entry !== ''),
    createdAt: num(row.created_at),
    rpId: row.rp_id ?? '',
  };
}

export interface StoredStockLimits {
  buy_per_usd: string;
  buy_weekly_usd: string;
  send_usdc: string;
  shop_per_order: string;
  send_eth: string;
  send_sol: string;
  /** The currency the person reads every limit in; the numbers stay in their own units. */
  currency: 'NGN' | 'USD';
  updated_at: number;
}

export interface StockAttempt {
  readonly id: string;
  readonly userRefHash: string;
  readonly planId: string | null;
  readonly symbol: string;
  readonly usdcUnits: number;
  readonly network: 'sepolia' | 'mainnet';
  readonly chain: StockChain;
  readonly outcome: 'bought' | 'refused' | 'failed' | 'skipped';
  readonly reason: string;
  readonly txHash: string | null;
  readonly tokensAtomic: string | null;
  readonly at: number;
}

/** One transfer out of a person's own wallet, on the chain it left from. */
export interface StockTransfer {
  readonly id: string;
  readonly userRefHash: string;
  readonly chain: StockChain;
  /** `usdc` or `native`: what was moved. */
  readonly asset: string;
  readonly to: string;
  /** The amount as it was asked for, such as `1.5`. */
  readonly amount: string;
  /** The same amount in the currency's smallest unit. */
  readonly amountUnits: string;
  readonly network: 'sepolia' | 'mainnet';
  readonly symbol: string;
  readonly txHash: string | null;
  readonly explorer: string | null;
  /** `sent` once the chain has a hash, `failed` when signing or sending refused. */
  readonly outcome: 'sent' | 'failed';
  readonly reason: string | null;
  readonly at: number;
}

interface StockTransferRow {
  id: string;
  user_ref_hash: string;
  chain: string;
  asset: string;
  to_address: string;
  amount: string;
  amount_units: string;
  network: string;
  symbol: string;
  tx_hash: string | null;
  explorer: string | null;
  outcome: string;
  reason: string | null;
  at: string | number;
}

function toStockTransfer(row: StockTransferRow): StockTransfer {
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    chain: row.chain === 'solana' ? 'solana' : 'base',
    asset: row.asset,
    to: row.to_address,
    amount: row.amount,
    amountUnits: row.amount_units,
    network: row.network === 'mainnet' ? 'mainnet' : 'sepolia',
    symbol: row.symbol,
    txHash: row.tx_hash,
    explorer: row.explorer,
    outcome: row.outcome === 'sent' ? 'sent' : 'failed',
    reason: row.reason,
    at: num(row.at),
  };
}

interface StockPlanRow {
  id: string;
  user_ref_hash: string;
  symbol: string;
  usdc_units: string | number;
  frequency: string;
  rule: string | null;
  chain: string | null;
  next_run_at: string | number;
  active: number;
  created_at: string | number;
  updated_at: string | number;
}

interface StockAttemptRow {
  id: string;
  user_ref_hash: string;
  plan_id: string | null;
  symbol: string;
  usdc_units: string | number;
  network: string;
  chain: string | null;
  outcome: string;
  reason: string;
  tx_hash: string | null;
  tokens_atomic: string | null;
  at: string | number;
}

/** Postgres hands 64-bit integers and COUNT() back as text. */
function num(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return 0;
}

function maybeNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return num(value);
}

function toStockPlan(row: StockPlanRow): StockPlan {
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    symbol: row.symbol,
    usdcUnits: num(row.usdc_units),
    frequency: row.frequency === 'daily' ? 'daily' : 'weekly',
    rule: row.rule ?? '{"kind":"always"}',
    chain: row.chain === 'solana' ? 'solana' : 'base',
    nextRunAt: num(row.next_run_at),
    active: num(row.active) === 1,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function toRepeatGrant(row: RepeatGrantRow): RepeatGrant {
  const status = row.status === 'active' || row.status === 'revoked' ? row.status : 'pending_approval';
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    merchant: row.merchant,
    itemId: row.item_id,
    title: row.title,
    quantity: num(row.quantity),
    maxPerOrderUnits: num(row.max_per_order_units),
    currency: row.currency,
    maxRuns: num(row.max_runs),
    runsUsed: num(row.runs_used),
    termsHash: row.terms_hash,
    status,
    approvedAt: row.approved_at === null ? null : num(row.approved_at),
    approvalChallenge: row.approval_challenge,
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
    revokedAt: row.revoked_at === null ? null : num(row.revoked_at),
  };
}

function toStockAttempt(row: StockAttemptRow): StockAttempt {
  const outcome = row.outcome === 'bought' || row.outcome === 'refused' || row.outcome === 'skipped' ? row.outcome : 'failed';
  return {
    id: row.id,
    userRefHash: row.user_ref_hash,
    planId: row.plan_id,
    symbol: row.symbol,
    usdcUnits: num(row.usdc_units),
    network: row.network === 'mainnet' ? 'mainnet' : 'sepolia',
    chain: row.chain === 'solana' ? 'solana' : 'base',
    outcome,
    reason: row.reason,
    txHash: row.tx_hash,
    tokensAtomic: row.tokens_atomic,
    at: num(row.at),
  };
}

/** Whether the card run on this order handed the person a page to pay on. */
function handedOffPayment(cardPayment: string | null): boolean {
  if (cardPayment === null || cardPayment === '') return false;
  try {
    const state = JSON.parse(cardPayment) as { handed_off?: unknown; payment_url?: unknown };
    return state.handed_off === true || (typeof state.payment_url === 'string' && state.payment_url !== '');
  } catch {
    return false;
  }
}

function toOrder(row: OrderRow): StoredOrder {
  const verifiedAt = maybeNum(row.approval_verified_at);
  const approval: Approval | null =
    row.approval_challenge && verifiedAt
      ? { challengeId: row.approval_challenge, verifiedAt, termsHash: row.approval_terms_hash ?? '' }
      : null;
  return {
    id: row.id,
    developerId: row.developer_id,
    merchant: row.merchant,
    quoteId: row.quote_id,
    termsHash: row.terms_hash,
    status: row.status,
    approval,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    title: row.title,
    quantity: num(row.quantity),
    total: { currency: row.currency, units: num(row.total_units) },
    maxSpend: { currency: row.currency, units: num(row.max_spend_units) },
    receipt: row.receipt,
    userRefHash: row.user_ref_hash,
    payment: row.payment ? (JSON.parse(row.payment) as StoredPayment) : null,
    payout: row.payout ? (JSON.parse(row.payout) as StoredPayout) : null,
    failureReason: row.failure_reason ?? null,
    city: row.city,
    device: row.device,
    checkoutUrl: row.checkout_url ?? null,
    merchantOrderRef: row.merchant_order_ref ?? null,
    statusUrl: row.status_url ?? null,
    observedAt: row.observed_at === null ? null : num(row.observed_at),
    selfPays: Boolean(row.self_pays),
    cardPayment: row.card_payment ? (JSON.parse(row.card_payment) as Record<string, unknown>) : null,
    vaultPayment: row.vault_payment ? (JSON.parse(row.vault_payment) as Record<string, unknown>) : null,
    cardIntent: row.card_intent ? (JSON.parse(row.card_intent) as CardIntent) : null,
  };
}

export class Store {
  readonly #db: Db;
  readonly #ready: Promise<void>;

  /**
   * A `postgres://` URL for the real thing; any other string is a local file.
   * `COMMERCE_TEST_DATABASE_URL` points every test at a real server instead of the
   * WebAssembly copy — minutes instead of an hour — with each store in its own
   * schema so test files can run in parallel.
   */
  constructor(target: string) {
    const override = (process.env.COMMERCE_TEST_DATABASE_URL ?? '').trim();
    this.#db = openDb(override === '' ? target : override, override === '' ? undefined : `t_${randomBytes(6).toString('hex')}`);
    this.#ready = this.#init();
  }

  async #init(): Promise<void> {
    await this.#db.exec(SCHEMA);
    // The approval terms column is added once. Rows approved before it existed
    // carry the terms they were approved for from that one backfill; once the
    // column exists a NULL in it is a deliberate fail-closed clear (a total
    // changed with no new terms to bind it) and is never refilled, or a restart
    // would revive an approval that was cleared.
    const approvalTermsKnown = (await this.#db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name='orders' AND column_name='approval_terms_hash'`,
    )).length > 0;
    // Additive only: a column a newer build needs on a database an older one made.
    await this.#db.exec(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS failure_reason TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT 'Lagos';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS device TEXT NOT NULL DEFAULT 'desktop';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_url TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_order_ref TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS status_url TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS observed_at BIGINT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS self_pays BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_payment TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS vault_payment TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_intent TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS approval_terms_hash TEXT;
      ALTER TABLE crossmint_cards ADD COLUMN IF NOT EXISTS email TEXT;
      ALTER TABLE crossmint_cards ADD COLUMN IF NOT EXISTS country_code TEXT;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS brand TEXT;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS last4 TEXT;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS exp_month INTEGER;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS exp_year INTEGER;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS email TEXT;
      ALTER TABLE crossmint_payment_methods ADD COLUMN IF NOT EXISTS country_code TEXT;
      ALTER TABLE stock_plans ADD COLUMN IF NOT EXISTS rule TEXT NOT NULL DEFAULT '{"kind":"always"}';
      ALTER TABLE stock_passkey_resets ADD COLUMN IF NOT EXISTS link_hash TEXT;
      ALTER TABLE stock_plans ADD COLUMN IF NOT EXISTS chain TEXT NOT NULL DEFAULT 'base';
      ALTER TABLE stock_attempts ADD COLUMN IF NOT EXISTS chain TEXT NOT NULL DEFAULT 'base';
      ALTER TABLE developers ADD COLUMN IF NOT EXISTS revoked_at BIGINT;
      ALTER TABLE stock_limits ADD COLUMN IF NOT EXISTS shop_per_order TEXT NOT NULL DEFAULT '50000.00';
      ALTER TABLE stock_limits ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';
      ALTER TABLE stock_passkeys ADD COLUMN IF NOT EXISTS rp_id TEXT NOT NULL DEFAULT '';
      INSERT INTO crossmint_payment_methods(user_ref_hash, payment_method_id, linked_at)
        SELECT user_ref_hash, payment_method_id, linked_at FROM crossmint_cards
        ON CONFLICT (user_ref_hash, payment_method_id) DO NOTHING;
    `);
    if (!approvalTermsKnown) {
      await this.#db.exec(
        `UPDATE orders SET approval_terms_hash = terms_hash
          WHERE approval_challenge IS NOT NULL AND approval_verified_at IS NOT NULL AND approval_terms_hash IS NULL`,
      );
    }
    // A passkey belongs to one domain now: widen a table made when it was one per person.
    const passkeyKey = await this.#db.query<{ attname: string }>(
      `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'stock_passkeys'::regclass AND i.indisprimary`,
    );
    if (passkeyKey.length === 1 && passkeyKey[0]?.attname === 'user_ref_hash') {
      await this.#db.exec(`
        ALTER TABLE stock_passkeys DROP CONSTRAINT stock_passkeys_pkey;
        ALTER TABLE stock_passkeys ADD PRIMARY KEY (user_ref_hash, rp_id);
      `);
    }
  }

  async close(): Promise<void> {
    await this.#ready;
    await this.#db.close();
  }

  async #all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    await this.#ready;
    return this.#db.query<T>(sql, params);
  }

  async #one<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    const rows = await this.#all<T>(sql, params);
    return rows[0];
  }

  async #tx<T>(work: () => Promise<T>): Promise<T> {
    await this.#ready;
    return this.#db.transaction(work);
  }

  async registerDeveloper(input: {
    name: string;
    webhookUrl?: string | null;
    webhookSecretId?: string | null;
    testMode?: boolean;
    now?: number;
  }): Promise<CreatedDeveloper> {
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      throw new CommerceError('invalid_input', 'developer name required');
    }
    if (input.webhookUrl && !/^https:\/\//.test(input.webhookUrl)) {
      throw new CommerceError('invalid_input', 'webhook url must be https');
    }
    const apiKey = mintApiKey();
    const id = newId('dev');
    const now = input.now ?? Date.now();
    await this.#all(
      'INSERT INTO developers(id,name,key_hash,key_prefix,webhook_url,webhook_secret_id,test_mode,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, input.name.trim(), hashKey(apiKey), apiKey.slice(0, 14), input.webhookUrl ?? null, input.webhookSecretId ?? null, input.testMode === false ? 0 : 1, now],
    );
    return {
      id,
      name: input.name.trim(),
      webhookUrl: input.webhookUrl ?? null,
      webhookSecretId: input.webhookSecretId ?? null,
      testMode: input.testMode !== false,
      apiKey,
    };
  }

  /**
   * A developer row for a key the operator already holds — the one the MCP server
   * calls the API with. Registering creates a key the operator did not choose, so
   * a deployment that has both halves configured could still come up with a key
   * that belongs to nobody; this makes the row exist for whichever key was set.
   */
  async ensureDeveloperKey(rawKey: string, name: string, now = Date.now()): Promise<Developer> {
    if (typeof rawKey !== 'string' || rawKey.length < 20) {
      throw new CommerceError('invalid_input', 'a server key must be at least 20 characters');
    }
    const existing = await this.developerByKey(rawKey);
    if (existing) return existing;
    const id = newId('dev');
    // Test mode: a server key exists so tools can be called, not so money can move.
    await this.#all(
      'INSERT INTO developers(id,name,key_hash,key_prefix,webhook_url,webhook_secret_id,test_mode,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, name, hashKey(rawKey), rawKey.slice(0, 14), null, null, 1, now],
    );
    const row = await this.#one<{ id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number }>(
      'SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE id=$1',
      [id],
    );
    if (!row) throw new CommerceError('store_unavailable', 'the server key could not be recorded');
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: num(row.test_mode) === 1 };
  }

  async developerByKey(rawKey: string): Promise<Developer | null> {
    if (typeof rawKey !== 'string' || rawKey.length < 20) return null;
    const row = await this.#one<{ id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number }>(
      'SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE key_hash=$1 AND revoked_at IS NULL',
      [hashKey(rawKey)],
    );
    if (!row) return null;
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: num(row.test_mode) === 1 };
  }

  /**
   * Retirement, not deletion: the key stops working the moment it is revoked, and
   * the account's own history stays behind it so a support question can be answered.
   */
  async revokeDeveloperKey(developerId: string, now = Date.now()): Promise<boolean> {
    const row = await this.#one<{ revoked_at: string | number | null }>('SELECT revoked_at FROM developers WHERE id=$1', [developerId]);
    if (!row) throw new CommerceError('not_found', 'no such developer');
    await this.#all('UPDATE developers SET revoked_at=$2 WHERE id=$1', [developerId, now]);
    return row.revoked_at === null;
  }

  /** A new key for the same account, in the same breath as retiring the old one. */
  async rotateDeveloperKey(developerId: string): Promise<{ apiKey: string; keyPrefix: string }> {
    const apiKey = mintApiKey();
    await this.#all('UPDATE developers SET key_hash=$2,key_prefix=$3,revoked_at=NULL WHERE id=$1',
      [developerId, hashKey(apiKey), apiKey.slice(0, 14)]);
    return { apiKey, keyPrefix: apiKey.slice(0, 14) };
  }

  /**
   * Units held and settled per rolling window, stated in one currency.
   *
   * A reservation is kept in the currency of the order that made it, and the
   * windows span every order a developer placed, so a dollar order counts against
   * a naira ceiling through the stated rate rather than slipping past it.
   */
  async spend(developerId: string, currency: Currency, now = Date.now(), rate = ngnPerUsd()): Promise<Array<{ window: WindowName; units: number }>> {
    const out: Array<{ window: WindowName; units: number }> = [];
    for (const { name, seconds } of WINDOWS) {
      out.push({ window: name, units: await this.#used(developerId, currency, seconds, now, rate) });
    }
    return out;
  }

  async #used(developerId: string, currency: Currency, seconds: number, now: number, rate: number): Promise<number> {
    const rows = await this.#all<{ currency: string; units: string | number }>(
      "SELECT currency, COALESCE(SUM(units),0) AS units FROM reservations WHERE developer_id=$1 AND status IN ('held','settled') AND created_at>$2 GROUP BY currency",
      [developerId, now - seconds * 1000],
    );
    let total = 0;
    for (const row of rows) {
      if (!isCurrency(row.currency)) continue;
      total += convertMoney({ currency: row.currency, units: num(row.units) }, currency, rate).units;
    }
    return total;
  }

  /** Remember where a browser order stopped, so a later card step can reopen it. */
  async setCheckoutUrl(orderId: string, url: string): Promise<void> {
    await this.#all('UPDATE orders SET checkout_url=$1, updated_at=$2 WHERE id=$3', [url, Date.now(), orderId]);
  }

  /**
   * Create an order and hold its ceiling in one transaction. The per-order cap,
   * the rolling windows and the idempotency key are all decided here.
   */
  async createOrder(input: CreateOrderInput, caps: Caps, now = Date.now(), rate = ngnPerUsd()): Promise<StoredOrder> {
    assertCaps(caps);
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 10) {
      throw new CommerceError('invalid_input', 'quantity must be a whole number from 1 to 10');
    }
    if (input.total.currency !== input.maxSpend.currency) {
      throw new CommerceError(
        'invalid_input',
        `max_spend must be in ${input.total.currency}, the currency the quote priced, not ${input.maxSpend.currency}`,
        { quote_currency: input.total.currency, max_spend: input.maxSpend },
      );
    }
    if (typeof input.idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(input.idempotencyKey)) {
      throw new CommerceError('invalid_input', 'idempotency key must be 1 to 100 url-safe characters');
    }
    if (compareMoney(input.total, input.maxSpend) > 0) {
      throw new CommerceError(
        'spend_cap',
        `the quote total ${formatMoney(input.total)} ${input.total.currency} is above the max_spend ceiling ${formatMoney(input.maxSpend)} ${input.maxSpend.currency}`,
        { total: input.total, max_spend: input.maxSpend },
      );
    }
    // Caps are set in one currency, naira on this deployment, and a shop abroad
    // prices in dollars. The ceiling is converted at the stated rate so the same
    // cap bounds both, and a refusal names the cap, its currency and the converted
    // figure rather than leaving the person to work out why $35 was too much.
    const capCurrency = caps.perOrder.currency;
    const ceiling = convertMoney(input.maxSpend, capCurrency, rate);
    const converted = ceiling.currency === input.maxSpend.currency
      ? ''
      : ` (${formatMoney(ceiling)} ${capCurrency} at ${rate} naira per dollar)`;
    if (compareMoney(ceiling, caps.perOrder) > 0) {
      throw new CommerceError(
        'spend_cap',
        `max_spend ${formatMoney(input.maxSpend)} ${input.maxSpend.currency} is above the per-order cap of ${formatMoney(caps.perOrder)} ${capCurrency}${converted}`,
        { cap: caps.perOrder, max_spend: input.maxSpend, converted: ceiling, rate },
      );
    }

    return this.#tx(async () => {
      const existing = await this.#one<OrderRow>(
        `SELECT ${ROW_ORDER} FROM orders WHERE developer_id=$1 AND idempotency_key=$2`,
        [input.developerId, input.idempotencyKey],
      );
      if (existing) {
        if (existing.terms_hash !== input.termsHash
            || num(existing.max_spend_units) !== input.maxSpend.units
            || existing.currency !== input.maxSpend.currency) {
          throw new CommerceError('conflict', 'this idempotency key already carries a different order');
        }
        return toOrder(existing);
      }
      // A hold on an order nothing will ever pay only locks the person out of
      // their own cap: end those before measuring what is held.
      await this.#expireStale(input.developerId, now);
      const used = await this.spend(input.developerId, capCurrency, now, rate);
      const breach = breachOf(used, ceiling, caps);
      if (breach) {
        const holding = await this.#holding(input.developerId, breach.window, now, capCurrency, rate);
        const named = holding.length === 0
          ? ''
          : `; held by ${holding.slice(0, 5).map((entry) => `${entry.order_id} ${entry.title} ${formatMoney(entry.amount)} ${entry.amount.currency} (${entry.status})`).join(', ')}${holding.length > 5 ? ` and ${holding.length - 5} more` : ''}`;
        throw new CommerceError(
          'spend_cap',
          `the ${breach.window} spend cap of ${formatMoney(breach.cap)} ${breach.cap.currency} would be exceeded: ${formatMoney({ currency: capCurrency, units: breach.already })} ${capCurrency} already held plus ${formatMoney(breach.requested)} ${capCurrency}${converted}${named}`,
          { window: breach.window, used, cap: breach.cap, requested: breach.requested, held_by: holding },
        );
      }
      const id = newId('ord');
      await this.#all(
        `INSERT INTO orders(id,developer_id,merchant,quote_id,terms_hash,title,quantity,total_units,currency,
           max_spend_units,status,approval_challenge,approval_verified_at,receipt,user_ref_hash,idempotency_key,
           created_at,updated_at,city,device,self_pays) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'quoted',NULL,NULL,NULL,$11,$12,$13,$14,$15,$16,$17)`,
        [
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
          input.selfPays === true,
        ],
      );
      await this.#all(
        'INSERT INTO reservations(order_id,developer_id,currency,units,status,created_at) VALUES($1,$2,$3,$4,$5,$6)',
        [id, input.developerId, input.maxSpend.currency, input.maxSpend.units, 'held', now],
      );
      const row = await this.#one<OrderRow>(`SELECT ${ROW_ORDER} FROM orders WHERE id=$1`, [id]);
      return toOrder(row as OrderRow);
    });
  }

  async order(developerId: string, id: string): Promise<StoredOrder> {
    if (!/^ord_[0-9a-f]{24}$/.test(id)) throw new CommerceError('not_found', 'order not found');
    const row = await this.#one<OrderRow>(`SELECT ${ROW_ORDER} FROM orders WHERE id=$1 AND developer_id=$2`, [id, developerId]);
    if (!row) throw new CommerceError('not_found', 'order not found');
    return toOrder(row);
  }

  async orders(developerId: string, status?: OrderStatus, limit = 20): Promise<StoredOrder[]> {
    const rows = status
      ? await this.#all<OrderRow>(`SELECT ${ROW_ORDER} FROM orders WHERE developer_id=$1 AND status=$2 ORDER BY created_at DESC LIMIT $3`, [developerId, status, limit])
      : await this.#all<OrderRow>(`SELECT ${ROW_ORDER} FROM orders WHERE developer_id=$1 ORDER BY created_at DESC LIMIT $2`, [developerId, limit]);
    return rows.map(toOrder);
  }

  /**
   * Keep the instruction a rail stated, once per order. A second, different
   * instruction would be two accounts to pay for one purchase, so it is refused.
   */
  async recordPayment(developerId: string, id: string, payment: StoredPayment, now = Date.now()): Promise<StoredOrder> {
    const order = await this.order(developerId, id);
    if (order.status !== 'awaiting_user') {
      throw new CommerceError('conflict', `a ${order.status} order cannot take a payment instruction`);
    }
    if (order.payment) {
      if (order.payment.rail === payment.rail && order.payment.reference === payment.reference) return order;
      throw new CommerceError('conflict', 'this order already has a payment instruction');
    }
    await this.#all('UPDATE orders SET payment=$1, updated_at=$2 WHERE developer_id=$3 AND id=$4', [JSON.stringify(payment), now, developerId, id]);
    return this.order(developerId, id);
  }

  /**
   * Claim the one payout slot for an order before the rail is called. Only one
   * writer can move the payout from nothing to this claim, so a crash or a
   * second instance can never send a second transfer; a claim that never got a
   * processor id is never sent again.
   */
  async claimPayout(developerId: string, id: string, payout: StoredPayout, now = Date.now()): Promise<boolean> {
    const rows = await this.#all<{ id: string }>(
      `UPDATE orders SET payout=$1, updated_at=$2
        WHERE developer_id=$3 AND id=$4 AND payout IS NULL AND status='awaiting_user'
        RETURNING id`,
      [JSON.stringify({ ...payout, updatedAt: now }), now, developerId, id],
    );
    return rows.length > 0;
  }

  /**
   * Keep the payout sent to a merchant's account, once per order. A second
   * payout to a different account would be a second payment for one order, so
   * it is refused; a retry of the same payout updates what the rail said.
   */
  async recordPayout(developerId: string, id: string, payout: StoredPayout, now = Date.now()): Promise<StoredOrder> {
    const order = await this.order(developerId, id);
    if (order.payout && (order.payout.rail !== payout.rail || order.payout.reference !== payout.reference)) {
      throw new CommerceError('conflict', 'this order already has a payout');
    }
    await this.#all('UPDATE orders SET payout=$1, updated_at=$2 WHERE developer_id=$3 AND id=$4', [
      JSON.stringify({ ...payout, updatedAt: now }),
      now,
      developerId,
      id,
    ]);
    return this.order(developerId, id);
  }

  /**
   * Orders a worker may look at: approved, and waiting on the person to pay or on
   * the merchant to confirm. Oldest first, so nothing starves.
   */
  async ordersToReconcile(limit = 20, statuses: readonly OrderStatus[] = ['awaiting_user', 'paid']): Promise<StoredOrder[]> {
    const marks = statuses.map((_, index) => `$${index + 1}`).join(',');
    const rows = await this.#all<OrderRow>(
      `SELECT ${ROW_ORDER} FROM orders WHERE status IN (${marks}) AND approval_verified_at IS NOT NULL
         ORDER BY updated_at ASC LIMIT $${statuses.length + 1}`,
      [...statuses, limit],
    );
    return rows.map(toOrder);
  }

  /**
   * Orders waiting on a person who never paid: untouched for longer than the
   * window, with no payment instruction or one that has run out. Nothing will
   * move them, so the worker ends them and their hold is released.
   */
  async ordersToExpire(input: { now?: number; limit?: number; afterMs?: number; developerId?: string } = {}): Promise<Array<{ developerId: string; orderId: string }>> {
    const now = input.now ?? Date.now();
    const afterMs = Math.max(1, input.afterMs ?? UNPAID_ORDER_TTL_MS);
    const rows = input.developerId === undefined
      ? await this.#all<OrderRow>(
        `SELECT ${ROW_ORDER} FROM orders WHERE status='awaiting_user' AND updated_at <= $1 ORDER BY updated_at ASC LIMIT $2`,
        [now - afterMs, input.limit ?? 20],
      )
      : await this.#all<OrderRow>(
        `SELECT ${ROW_ORDER} FROM orders WHERE developer_id=$1 AND status='awaiting_user' AND updated_at <= $2 ORDER BY updated_at ASC LIMIT $3`,
        [input.developerId, now - afterMs, input.limit ?? 20],
      );
    const due: Array<{ developerId: string; orderId: string }> = [];
    for (const row of rows) {
      // A payout the rail is still settling is money on its way: never expire it.
      if (row.payout !== null) {
        const payout = JSON.parse(row.payout) as StoredPayout;
        if (payout.status === 'pending' || payout.status === 'paid') continue;
      }
      if (row.payment !== null) {
        const payment = JSON.parse(row.payment) as StoredPayment;
        if (payment.expiresAt === null || payment.expiresAt > now) continue;
      }
      // A card order waiting on the person's passkey approval keeps the day its
      // approval link lives: the link is still good, so the order is not dead.
      if (await this.#waitsForApproval(row, now)) continue;
      due.push({ developerId: row.developer_id, orderId: row.id });
    }
    return due;
  }

  /** Whether this is a card order still waiting on the person's passkey approval, with its link still live. */
  async #waitsForApproval(row: OrderRow, now: number): Promise<boolean> {
    if (row.approval_verified_at !== null) return false;
    if (now - num(row.created_at) >= APPROVAL_PENDING_TTL_MS) return false;
    const terms = await this.quoteForOrder(row.developer_id, row.quote_id).catch(() => null);
    const method = terms?.paymentMethod ?? '';
    return method === 'vaulted_card' || method === 'card';
  }

  /**
   * Ends the person's own orders that have waited too long with nothing that can
   * pay them, so a dead order never locks them out of their cap. Called inside
   * the order transaction, before the cap is measured.
   */
  async #expireStale(developerId: string, now: number): Promise<number> {
    let ended = 0;
    for (const due of await this.ordersToExpire({ now, limit: 50, developerId })) {
      const failed = await this.recordEvent(due.developerId, due.orderId, { type: 'failed', actor: 'system' }, { now, reason: EXPIRED_ORDER_REASON }).catch(() => null);
      if (failed) ended += 1;
    }
    return ended;
  }

  /**
   * What is holding a window's cap: the orders whose reservations still count,
   * newest first, so a refusal can name them rather than leaving the person to
   * guess what is taking up their limit.
   */
  async #holding(
    developerId: string,
    window: WindowName,
    now: number,
    currency: Currency,
    rate: number,
  ): Promise<Array<{ order_id: string; title: string; merchant: string; status: OrderStatus; amount: Money; created_at: number }>> {
    const seconds = WINDOWS.find((entry) => entry.name === window)?.seconds ?? 0;
    const rows = await this.#all<{ order_id: string; title: string; merchant: string; status: OrderStatus; currency: string; units: string | number; created_at: string | number }>(
      `SELECT r.order_id, o.title, o.merchant, o.status, r.currency, r.units, r.created_at
         FROM reservations r JOIN orders o ON o.id = r.order_id
        WHERE r.developer_id=$1 AND r.status IN ('held','settled') AND r.created_at>$2
        ORDER BY r.created_at DESC`,
      [developerId, now - seconds * 1000],
    );
    return rows.flatMap((row) => {
      if (!isCurrency(row.currency)) return [];
      return [{
        order_id: row.order_id,
        title: row.title,
        merchant: row.merchant,
        status: row.status,
        amount: convertMoney({ currency: row.currency, units: num(row.units) }, currency, rate),
        created_at: num(row.created_at),
      }];
    });
  }

  /** Apply one state-machine event and settle or release its hold atomically. */
  async recordEvent(
    developerId: string,
    id: string,
    event: OrderEvent,
    options: { now?: number; approval?: Approval; receipt?: string; reason?: string } = {},
  ): Promise<StoredOrder> {
    const now = options.now ?? Date.now();
    return this.#tx(async () => {
      const current = await this.order(developerId, id);
      const next = options.approval ? recordApproval(current, options.approval, now) : transition(current, event, now);
      // A terminal failure keeps why, so a status read can say it instead of
      // leaving the person to guess.
      const failureReason = next.status === 'failed' || next.status === 'cancelled'
        ? (options.reason ?? current.failureReason ?? null)
        : current.failureReason;

      await this.#all(
        'UPDATE orders SET status=$1, approval_challenge=$2, approval_verified_at=$3, approval_terms_hash=$4, receipt=$5, updated_at=$6, failure_reason=$7 WHERE id=$8 AND developer_id=$9',
        [
          next.status,
          next.approval?.challengeId ?? null,
          next.approval?.verifiedAt ?? null,
          next.approval?.termsHash ?? null,
          options.receipt ?? current.receipt,
          now,
          failureReason,
          id,
          developerId,
        ],
      );

      if (next.status === 'paid') {
        await this.#all("UPDATE reservations SET units=$1, status='settled', settled_at=$2 WHERE order_id=$3", [next.total.units, now, id]);
      }
      if (next.status === 'failed' || next.status === 'cancelled') {
        // A settled reservation is money that already left the account. Releasing
        // it would make the rolling spend understate what was actually spent.
        await this.#all("UPDATE reservations SET status='released', settled_at=$1 WHERE order_id=$2 AND status='held'", [now, id]);
      }
      return this.order(developerId, id);
    });
  }

  async recordUsage(input: {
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
  }, salt: string): Promise<UsageEvent> {
    const { userRef, ...rest } = input;
    const userRefHash = input.userRefHash ?? (userRef === undefined
      ? (() => { throw new CommerceError('invalid_input', 'an event needs a user reference or its hash'); })()
      : hashUserRef(userRef, salt));
    const event = usageEvent({ ...rest, userRefHash }, salt, input.now ?? new Date());
    await this.#all(
      'INSERT INTO events(developer_id,source,end_user_hash,type,merchant,order_id,amount_units,amount_currency,status,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [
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
      ],
    );
    return event;
  }

  async events(developerId: string, limit = 50): Promise<UsageEvent[]> {
    const rows = await this.#all<{
      developer_id: string;
      source: Source;
      end_user_hash: string;
      type: EventType;
      merchant: string;
      order_id: string | null;
      amount_units: string | number | null;
      amount_currency: Currency | null;
      status: OrderStatus | null;
      at: string | number;
    }>('SELECT * FROM events WHERE developer_id=$1 ORDER BY at DESC LIMIT $2', [developerId, limit]);
    return rows.map((row) => {
      const units = maybeNum(row.amount_units);
      return {
        developer_id: row.developer_id,
        source: SOURCES.includes(row.source) ? row.source : 'rest',
        end_user_hash: row.end_user_hash,
        type: row.type,
        merchant: row.merchant,
        order_id: row.order_id,
        amount: units && row.amount_currency ? { currency: row.amount_currency, units } : null,
        status: row.status,
        timestamp: new Date(num(row.at)).toISOString(),
      };
    });
  }

  /** Developers with at least one event in the window. */
  async activeDevelopers(days = 30, now = Date.now()): Promise<number> {
    const row = await this.#one<{ n: string | number }>('SELECT COUNT(DISTINCT developer_id) AS n FROM events WHERE at>$1', [now - days * 86_400_000]);
    return num(row?.n);
  }

  /** Distinct salted consumers per source, in the current rolling week or month. */
  async consumers(source: Source | undefined, period: 'week' | 'month' = 'week', now = Date.now()): Promise<number> {
    const since = now - (period === 'week' ? 604_800_000 : 2_592_000_000);
    const row = source
      ? await this.#one<{ n: string | number }>('SELECT COUNT(DISTINCT end_user_hash) AS n FROM events WHERE source=$1 AND at>$2', [source, since])
      : await this.#one<{ n: string | number }>('SELECT COUNT(DISTINCT end_user_hash) AS n FROM events WHERE at>$1', [since]);
    return num(row?.n);
  }

  async ordersByStatus(developerId?: string): Promise<Array<{ status: OrderStatus; count: number }>> {
    const rows = developerId
      ? await this.#all<{ status: OrderStatus; count: string | number }>('SELECT status, COUNT(*) AS count FROM orders WHERE developer_id=$1 GROUP BY status', [developerId])
      : await this.#all<{ status: OrderStatus; count: string | number }>('SELECT status, COUNT(*) AS count FROM orders GROUP BY status');
    return rows.map((row) => ({ status: row.status, count: num(row.count) }));
  }

  /** From a search event to a placed order, counted per stage. */
  async funnel(developerId?: string): Promise<Array<{ stage: EventType; count: number }>> {
    const stages: EventType[] = ['search', 'quote', 'order_created', 'approved', 'paid', 'placed'];
    const out: Array<{ stage: EventType; count: number }> = [];
    for (const stage of stages) {
      const row = developerId
        ? await this.#one<{ n: string | number }>('SELECT COUNT(*) AS n FROM events WHERE type=$1 AND developer_id=$2', [stage, developerId])
        : await this.#one<{ n: string | number }>('SELECT COUNT(*) AS n FROM events WHERE type=$1', [stage]);
      out.push({ stage, count: num(row?.n) });
    }
    return out;
  }

  /** Placed orders over placed plus failed, per merchant. */
  async merchantSuccessRate(): Promise<Array<{ merchant: string; placed: number; failed: number; rate: number }>> {
    const rows = await this.#all<{ merchant: string; placed: string | number; failed: string | number }>(
      "SELECT merchant, SUM(CASE WHEN status IN ('placed','shipped') THEN 1 ELSE 0 END) AS placed, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed FROM orders GROUP BY merchant",
    );
    return rows.map((row) => {
      const placed = num(row.placed);
      const failed = num(row.failed);
      return {
        merchant: row.merchant,
        placed,
        failed,
        rate: placed + failed === 0 ? 0 : Number((placed / (placed + failed)).toFixed(4)),
      };
    });
  }

  /**
   * The encrypted blob for one merchant. The store never sees the plaintext: it
   * keeps bytes that were encrypted under a key it does not have.
   */
  async upsertMerchantCredential(
    row: { merchantId: string; platform: string; storeUrl: string; ciphertext: string },
    now = Date.now(),
  ): Promise<void> {
    await this.#all(
      `INSERT INTO merchant_credentials(merchant_id,platform,store_url,ciphertext,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT(merchant_id) DO UPDATE SET platform=excluded.platform, store_url=excluded.store_url,
           ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`,
      [row.merchantId, row.platform, row.storeUrl, row.ciphertext, now, now],
    );
  }

  async merchantCredentialRow(
    merchantId: string,
  ): Promise<{ merchantId: string; platform: string; storeUrl: string; ciphertext: string; updatedAt: number } | null> {
    const row = await this.#one<{ merchant_id: string; platform: string; store_url: string; ciphertext: string; updated_at: string | number }>(
      'SELECT merchant_id,platform,store_url,ciphertext,updated_at FROM merchant_credentials WHERE merchant_id=$1',
      [merchantId],
    );
    if (!row) return null;
    return { merchantId: row.merchant_id, platform: row.platform, storeUrl: row.store_url, ciphertext: row.ciphertext, updatedAt: num(row.updated_at) };
  }

  async merchantCredentialRows(): Promise<Array<{ merchantId: string; platform: string; storeUrl: string; updatedAt: number }>> {
    const rows = await this.#all<{ merchant_id: string; platform: string; store_url: string; updated_at: string | number }>(
      'SELECT merchant_id,platform,store_url,updated_at FROM merchant_credentials ORDER BY merchant_id',
    );
    return rows.map((row) => ({ merchantId: row.merchant_id, platform: row.platform, storeUrl: row.store_url, updatedAt: num(row.updated_at) }));
  }

  async deleteMerchantCredential(merchantId: string): Promise<boolean> {
    const rows = await this.#all<{ merchant_id: string }>(
      'DELETE FROM merchant_credentials WHERE merchant_id=$1 RETURNING merchant_id',
      [merchantId],
    );
    return rows.length > 0;
  }

  /** One order by id, without the caller's developer scope: an approval link is signed, not keyed. */
  async orderByAnyDeveloper(id: string): Promise<StoredOrder | null> {
    const row = await this.#one<OrderRow>(`SELECT ${ROW_ORDER} FROM orders WHERE id=$1`, [id]);
    return row ? toOrder(row) : null;
  }

  async tryDeveloperById(id: string): Promise<Developer | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    const row = await this.#one<{ id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number }>(
      'SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE id=$1',
      [id],
    );
    if (!row) return null;
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: num(row.test_mode) === 1 };
  }

  /** Where this developer's order.updated is delivered; empty text clears it. */
  async setWebhookUrl(developerId: string, url: string | null): Promise<Developer> {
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
    await this.#all('UPDATE developers SET webhook_url=$1 WHERE id=$2', [trimmed === '' ? null : trimmed, developerId]);
    return this.developerById(developerId);
  }

  /** Test mode is a developer-level switch: a rail still refuses a live key outright. */
  async setTestMode(developerId: string, testMode: boolean): Promise<Developer> {
    await this.#all('UPDATE developers SET test_mode=$1 WHERE id=$2', [testMode ? 1 : 0, developerId]);
    return this.developerById(developerId);
  }

  async developerById(id: string): Promise<Developer> {
    const row = await this.#one<{ id: string; name: string; webhook_url: string | null; webhook_secret_id: string | null; test_mode: number }>(
      'SELECT id,name,webhook_url,webhook_secret_id,test_mode FROM developers WHERE id=$1',
      [id],
    );
    if (!row) throw new CommerceError('unauthorized', 'unknown developer');
    return { id: row.id, name: row.name, webhookUrl: row.webhook_url, webhookSecretId: row.webhook_secret_id, testMode: num(row.test_mode) === 1 };
  }

  async markOrderObserved(orderId: string, now = Date.now()): Promise<void> {
    await this.#all('UPDATE orders SET observed_at=$2 WHERE id=$1', [orderId, now]);
  }

  /**
   * Orders with a page worth reading again: the store's status page exists, the
   * order is not finished, and its own interval has passed since the last look.
   * Two weeks in, a page that never changed is not worth another read.
   */
  async ordersToObserve(input: { now?: number; limit?: number } = {}): Promise<Array<{ developerId: string; orderId: string }>> {
    const now = input.now ?? Date.now();
    const rows = await this.#all<{ id: string; developer_id: string; status: string; status_url: string | null; observed_at: string | number | null; created_at: string | number; card_payment: string | null }>(
      `SELECT id,developer_id,status,status_url,observed_at,created_at,card_payment FROM orders
       WHERE status_url IS NOT NULL AND status IN ('awaiting_user','paid','placed')
       ORDER BY COALESCE(observed_at, 0) ASC LIMIT $1`,
      [input.limit ?? 20],
    );
    return rows
      .filter((row) => {
        if (now - num(row.created_at) > 14 * 86_400_000) return false;
        const handedOff = handedOffPayment(row.card_payment);
        const age = now - num(row.created_at);
        const interval = observationIntervalMs(row.status, row.status_url, handedOff, age);
        if (interval === null) return false;
        const last = row.observed_at === null ? 0 : num(row.observed_at);
        return last === 0 || now - last >= interval;
      })
      .map((row) => ({ developerId: row.developer_id, orderId: row.id }));
  }

  /**
   * Where the card payment run for this order stands. Kept on the order so a
   * restarted process still knows a run was in flight and can reconcile it.
   */
  async setCardPayment(developerId: string, orderId: string, state: Record<string, unknown>): Promise<void> {
    await this.#all('UPDATE orders SET card_payment=$3 WHERE id=$1 AND developer_id=$2', [orderId, developerId, JSON.stringify(state)]);
  }

  /**
   * Where the vault card payment run for this order stands. Kept on the order
   * so a restarted process still knows the links already handed to the person.
   */
  async setVaultPayment(developerId: string, orderId: string, state: Record<string, unknown>): Promise<void> {
    await this.#all('UPDATE orders SET vault_payment=$3 WHERE id=$1 AND developer_id=$2', [orderId, developerId, JSON.stringify(state)]);
  }

  /** Remember the one card allowance minted for this order, so a retry resumes it. */
  async setCardIntent(developerId: string, orderId: string, intent: CardIntent): Promise<void> {
    await this.#all('UPDATE orders SET card_intent=$3 WHERE id=$1 AND developer_id=$2', [orderId, developerId, JSON.stringify(intent)]);
  }

  /**
   * Take the lease to start a card run for this order. One instance at a time:
   * a `paying` run whose lease is still live belongs to another process and is
   * read, not started again; an expired lease (a dead process) may be taken.
   */
  async claimCardRun(developerId: string, orderId: string, leaseMs: number, now = Date.now(), owner = ''): Promise<boolean> {
    const claimed = await this.#all<{ id: string }>(
      `UPDATE orders SET card_payment=$3
        WHERE id=$1 AND developer_id=$2
          AND (
            card_payment IS NULL
            OR card_payment::jsonb->>'status' IS DISTINCT FROM 'paying'
            OR COALESCE((card_payment::jsonb->>'lease_until')::bigint, 0) <= $4
          )
        RETURNING id`,
      [orderId, developerId, JSON.stringify({ status: 'paying', started_at: now, lease_until: now + leaseMs, lease_owner: owner }), now],
    );
    return claimed.length > 0;
  }

  /**
   * Extend a paying run's lease while its process is still alive; false when the
   * lease was lost (taken over after it expired), so the run can stop before it
   * submits anything.
   */
  async renewCardRun(developerId: string, orderId: string, leaseMs: number, now = Date.now(), owner = ''): Promise<boolean> {
    const rows = await this.#all<{ id: string }>(
      `UPDATE orders
          SET card_payment = jsonb_set(card_payment::jsonb, '{lease_until}', to_jsonb($4::bigint))::text
        WHERE id=$1 AND developer_id=$2
          AND card_payment::jsonb->>'status' = 'paying'
          AND card_payment::jsonb->>'lease_owner' = $5
          AND COALESCE((card_payment::jsonb->>'lease_until')::bigint, 0) > $3
        RETURNING id`,
      [orderId, developerId, now, now + leaseMs, owner],
    );
    return rows.length > 0;
  }

  /**
   * Take the lease to run a paying step for this order (a vault checkout, for
   * one). One instance at a time: a live lease belongs to the instance that took
   * it, and an expired one (a dead process) may be taken over.
   */
  async claimOrderLease(orderId: string, kind: string, leaseMs: number, now = Date.now(), owner = ''): Promise<boolean> {
    const rows = await this.#all<{ order_id: string }>(
      `INSERT INTO order_leases(order_id, kind, owner, lease_until) VALUES($1, $2, $3, $4)
       ON CONFLICT (order_id, kind) DO UPDATE SET lease_until = EXCLUDED.lease_until, owner = EXCLUDED.owner
         WHERE order_leases.lease_until <= $5
       RETURNING order_id`,
      [orderId, kind, owner, now + leaseMs, now],
    );
    return rows.length > 0;
  }

  /** Extend a lease this instance still holds; false when it was lost. */
  async renewOrderLease(orderId: string, kind: string, leaseMs: number, now = Date.now(), owner = ''): Promise<boolean> {
    const rows = await this.#all<{ order_id: string }>(
      'UPDATE order_leases SET lease_until=$4 WHERE order_id=$1 AND kind=$2 AND owner=$5 AND lease_until > $3 RETURNING order_id',
      [orderId, kind, now, now + leaseMs, owner],
    );
    return rows.length > 0;
  }

  /** Let go of a lease when the step finished (or failed). */
  async releaseOrderLease(orderId: string, kind: string, owner = ''): Promise<void> {
    await this.#all('DELETE FROM order_leases WHERE order_id=$1 AND kind=$2 AND owner=$3', [orderId, kind, owner]);
  }

  /** The store's own number for the order its checkout created, and where to watch it. */
  async setMerchantPlaced(orderId: string, placed: { ref: string | null; statusUrl: string | null }, now = Date.now()): Promise<void> {
    await this.#all('UPDATE orders SET merchant_order_ref=COALESCE($2, merchant_order_ref), status_url=COALESCE($3, status_url), updated_at=$4 WHERE id=$1', [
      orderId, placed.ref, placed.statusUrl, now,
    ]);
  }

  /**
   * The total the merchant's own checkout states, when it differs from the quote
   * (a cinema's booking fee, for one). The order and its hold follow it, so what
   * is settled is what the person was asked to pay.
   */
  async updateOrderTotal(developerId: string, orderId: string, total: Money, now = Date.now(), termsHash?: string): Promise<void> {
    // A changed total is a new consent: the new terms hash binds the order, and
    // when no terms hash can be computed the old approval is cleared outright so
    // it can never fall back to covering the new total.
    await this.#all(
      `UPDATE orders
          SET total_units=$3, updated_at=$4, terms_hash=COALESCE($5, terms_hash),
              approval_terms_hash=CASE WHEN $5::text IS NULL THEN NULL ELSE approval_terms_hash END
        WHERE id=$1 AND developer_id=$2`,
      [orderId, developerId, total.units, now, termsHash ?? null],
    );
    await this.#all("UPDATE reservations SET units=$2 WHERE order_id=$1 AND status='held'", [orderId, total.units]);
  }

  /** A consent nonce already spent, so a restart cannot spend it on a second allowance. */
  async rememberSpentConsent(nonce: string, until: number, intentId: string): Promise<void> {
    await this.claimSpentConsent(nonce, until, intentId);
  }

  /**
   * Claim a consent spend once. The first instance wins. A later instance is
   * told no unless it is claiming the same intent, so a replay cannot mint
   * another allowance.
   */
  async claimSpentConsent(nonce: string, until: number, intentId: string): Promise<{ ok: boolean; intentId: string }> {
    const key = `consent:${nonce}`;
    const inserted = await this.#all<{ key: string }>(
      'INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING RETURNING key',
      [key, JSON.stringify({ until, intentId })],
    );
    if (inserted.length > 0) return { ok: true, intentId };
    const row = await this.#one<{ value: string }>('SELECT value FROM meta WHERE key=$1', [key]);
    if (!row) return { ok: false, intentId };
    try {
      const parsed = JSON.parse(row.value) as { intentId?: string };
      if (parsed.intentId === intentId) return { ok: true, intentId };
      return { ok: false, intentId: typeof parsed.intentId === 'string' ? parsed.intentId : intentId };
    } catch {
      return { ok: false, intentId };
    }
  }

  async spentConsents(now = Date.now()): Promise<Array<{ nonce: string; until: number; intentId: string }>> {
    const rows = await this.#all<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key LIKE 'consent:%'");
    const out: Array<{ nonce: string; until: number; intentId: string }> = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value) as { until?: number; intentId?: string };
        if (typeof parsed.until !== 'number' || parsed.until <= now || typeof parsed.intentId !== 'string') continue;
        out.push({ nonce: row.key.slice('consent:'.length), until: parsed.until, intentId: parsed.intentId });
      } catch {
        continue;
      }
    }
    return out;
  }

  /** Remember the Nomba or Paystack page a cinema opened, even when a store page was already stored. */
  async rememberPaymentPage(developerId: string, orderId: string, statusUrl: string, now = Date.now()): Promise<void> {
    if (!paymentWatchUrl(statusUrl)) return;
    await this.#all('UPDATE orders SET status_url=$3, updated_at=$4 WHERE id=$1 AND developer_id=$2', [orderId, developerId, statusUrl, now]);
  }

  /** One quote's terms, as the API persists them before an order exists. */
  async rememberQuote(developerId: string, quoteId: string, terms: QuoteTerms, now = Date.now()): Promise<void> {
    await this.#all(
      'INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      [`quote:${developerId}:${quoteId}`, JSON.stringify({ terms, expiresAt: terms.expiresAt, at: now })],
    );
  }

  async quote(developerId: string, quoteId: string, now = Date.now()): Promise<QuoteTerms> {
    const row = await this.#one<{ value: string }>('SELECT value FROM meta WHERE key=$1', [`quote:${developerId}:${quoteId}`]);
    if (!row) throw new CommerceError('not_found', 'quote not found; prepare a fresh quote');
    const parsed = JSON.parse(row.value) as { terms: QuoteTerms; expiresAt: number };
    if (parsed.expiresAt <= now) {
      await this.#all('DELETE FROM meta WHERE key=$1', [`quote:${developerId}:${quoteId}`]);
      throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
    }
    return parsed.terms;
  }

  /**
   * The terms an order was created from, readable after the quote's own expiry.
   *
   * A quote lives ninety seconds for pricing, but an order's approval link can
   * take longer than that to be answered: the card step still needs the item and
   * the cinema booking the order was made from. Reading it here never deletes it.
   */
  async quoteForOrder(developerId: string, quoteId: string): Promise<QuoteTerms | null> {
    const row = await this.#one<{ value: string }>('SELECT value FROM meta WHERE key=$1', [`quote:${developerId}:${quoteId}`]);
    if (!row) return null;
    try {
      return (JSON.parse(row.value) as { terms: QuoteTerms }).terms;
    } catch {
      return null;
    }
  }

  /**
   * The last daily checkout smoke run, so a restarted worker does not run it
   * again before it is due.
   */
  async checkoutsSmoke(): Promise<{ at: number; report: unknown } | null> {
    const row = await this.#one<{ value: string }>('SELECT value FROM meta WHERE key=$1', ['checkouts_smoke']);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as { at?: unknown; report?: unknown };
      if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null;
      return { at: parsed.at, report: parsed.report ?? null };
    } catch {
      return null;
    }
  }

  async rememberCheckoutsSmoke(report: unknown, at = Date.now()): Promise<void> {
    await this.#all(
      'INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ['checkouts_smoke', JSON.stringify({ at, report })],
    );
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
  async enqueueDelivery(orderId: string, status: OrderStatus, url: string, payload: string, now = Date.now()): Promise<string> {
    const existing = await this.#one<{ id: string }>('SELECT id FROM deliveries WHERE order_id=$1 AND status=$2', [orderId, status]);
    if (existing) return existing.id;
    const id = `evt_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    await this.#all(
      'INSERT INTO deliveries(id,order_id,status,url,payload,attempts,next_attempt_at) VALUES($1,$2,$3,$4,$5,0,$6)',
      [id, orderId, status, url, payload, now],
    );
    return id;
  }

  async pendingDeliveries(now = Date.now(), limit = 20): Promise<Array<{
    id: string;
    url: string;
    payload: string;
    attempts: number;
    developerId: string;
    webhookSecretId: string | null;
  }>> {
    const rows = await this.#all<{
      id: string;
      url: string;
      payload: string;
      attempts: string | number;
      developer_id: string;
      webhook_secret_id: string | null;
    }>(
      `SELECT d.id, d.url, d.payload, d.attempts, o.developer_id, dev.webhook_secret_id
       FROM deliveries d JOIN orders o ON o.id=d.order_id LEFT JOIN developers dev ON dev.id=o.developer_id
       WHERE d.delivered_at IS NULL AND d.next_attempt_at<=$1 ORDER BY d.next_attempt_at LIMIT $2`,
      [now, limit],
    );
    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      payload: row.payload,
      attempts: num(row.attempts),
      developerId: row.developer_id,
      webhookSecretId: row.webhook_secret_id,
    }));
  }

  async markDelivered(id: string, now = Date.now()): Promise<void> {
    await this.#all('UPDATE deliveries SET delivered_at=$1, last_error=NULL WHERE id=$2', [now, id]);
  }

  /** Retry later, or stop for good when the developer's endpoint is gone. */
  async markUndelivered(id: string, reason: string, nextAttemptAt: number | null): Promise<void> {
    if (nextAttemptAt === null) {
      await this.#all('UPDATE deliveries SET next_attempt_at=$1, last_error=$2 WHERE id=$3', [Number.MAX_SAFE_INTEGER, reason, id]);
      return;
    }
    await this.#all('UPDATE deliveries SET attempts=attempts+1, next_attempt_at=$1, last_error=$2 WHERE id=$3', [nextAttemptAt, reason, id]);
  }

  async deliveryFor(orderId: string, status: OrderStatus): Promise<{ attempts: number; deliveredAt: number | null; lastError: string | null } | null> {
    const row = await this.#one<{ attempts: string | number; delivered_at: string | number | null; last_error: string | null }>(
      'SELECT attempts,delivered_at,last_error FROM deliveries WHERE order_id=$1 AND status=$2',
      [orderId, status],
    );
    return row ? { attempts: num(row.attempts), deliveredAt: maybeNum(row.delivered_at), lastError: row.last_error } : null;
  }

  // Stock DCA. One table per question: what repeats, what happened, what is held.

  async createStockPlan(input: {
    userRefHash: string;
    symbol: string;
    usdcUnits: number;
    frequency: 'daily' | 'weekly';
    rule?: string;
    chain?: StockChain;
    nextRunAt: number;
    approved?: boolean;
    now?: number;
  }): Promise<StockPlan> {
    if (!Number.isSafeInteger(input.usdcUnits) || input.usdcUnits <= 0) {
      throw new CommerceError('invalid_input', 'a plan needs a positive USDC amount');
    }
    const at = input.now ?? Date.now();
    const id = newId('pln');
    await this.#all(
      `INSERT INTO stock_plans(id,user_ref_hash,symbol,usdc_units,frequency,rule,chain,next_run_at,active,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, input.userRefHash, input.symbol, input.usdcUnits, input.frequency,
       input.rule ?? '{"kind":"always"}', input.chain ?? 'base', input.nextRunAt, input.approved === false ? 0 : 1, at, at],
    );
    const row = await this.#one<StockPlanRow>('SELECT * FROM stock_plans WHERE id=$1', [id]);
    return toStockPlan(row as StockPlanRow);
  }

  async stockPlan(id: string): Promise<StockPlan> {
    const row = await this.#one<StockPlanRow>('SELECT * FROM stock_plans WHERE id=$1', [id]);
    if (!row) throw new CommerceError('not_found', 'no such stock plan');
    return toStockPlan(row);
  }

  async stockPlans(userRefHash: string, options: { activeOnly?: boolean } = {}): Promise<StockPlan[]> {
    const clauses = ['user_ref_hash=$1'];
    if (options.activeOnly) clauses.push('active=1');
    const rows = await this.#all<StockPlanRow>(`SELECT * FROM stock_plans WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`, [userRefHash]);
    return rows.map(toStockPlan);
  }

  /** Due plans, oldest first. An inactive plan is never returned. */
  async stockPlansDue(now = Date.now(), limit = 20, chain?: StockChain): Promise<StockPlan[]> {
    const rows = chain === undefined
      ? await this.#all<StockPlanRow>(
          'SELECT * FROM stock_plans WHERE active=1 AND next_run_at<=$1 ORDER BY next_run_at LIMIT $2',
          [now, limit],
        )
      : await this.#all<StockPlanRow>(
          'SELECT * FROM stock_plans WHERE active=1 AND next_run_at<=$1 AND chain=$3 ORDER BY next_run_at LIMIT $2',
          [now, limit, chain],
        );
    return rows.map(toStockPlan);
  }

  async updateStockPlan(id: string, change: { nextRunAt?: number; active?: boolean; symbol?: string; usdcUnits?: number; frequency?: 'daily' | 'weekly'; rule?: string; chain?: StockChain }, now = Date.now()): Promise<StockPlan> {
    const plan = await this.stockPlan(id);
    const next = {
      symbol: change.symbol ?? plan.symbol,
      usdcUnits: change.usdcUnits ?? plan.usdcUnits,
      frequency: change.frequency ?? plan.frequency,
      rule: change.rule ?? plan.rule,
      chain: change.chain ?? plan.chain,
      nextRunAt: change.nextRunAt ?? plan.nextRunAt,
      active: change.active === undefined ? plan.active : change.active,
    };
    await this.#all(
      'UPDATE stock_plans SET symbol=$1,usdc_units=$2,frequency=$3,rule=$4,chain=$5,next_run_at=$6,active=$7,updated_at=$8 WHERE id=$9',
      [next.symbol, next.usdcUnits, next.frequency, next.rule, next.chain, next.nextRunAt, next.active ? 1 : 0, now, id],
    );
    return this.stockPlan(id);
  }

  /** Every stock an active plan is watching, with the rail that fills it, so each keeps a history. */
  async stockPlanTargets(): Promise<Array<{ symbol: string; chain: StockChain }>> {
    const rows = await this.#all<{ symbol: string; chain: string | null }>(
      'SELECT DISTINCT symbol, chain FROM stock_plans WHERE active=1 ORDER BY symbol',
    );
    return rows.map((row) => ({ symbol: row.symbol, chain: row.chain === 'solana' ? 'solana' : 'base' }));
  }

  async recordStockQuote(symbol: string, priceMicros: number, now = Date.now()): Promise<void> {
    if (!Number.isSafeInteger(priceMicros) || priceMicros <= 0) {
      throw new CommerceError('invalid_input', 'a price must be a positive whole number of micro USDC');
    }
    await this.#all('INSERT INTO stock_quotes(symbol,price_micros,at) VALUES($1,$2,$3)', [symbol, priceMicros, now]);
  }

  /** The average and count a dip rule judges on, over the window it asked for. */
  async stockQuoteStats(symbol: string, since: number): Promise<{ average: number | null; count: number }> {
    const row = await this.#one<{ average: string | number | null; count: string | number }>(
      'SELECT AVG(price_micros) AS average, COUNT(*) AS count FROM stock_quotes WHERE symbol=$1 AND at>=$2',
      [symbol, since],
    );
    const average = maybeNum(row?.average);
    return { average: average === null ? null : Math.round(average), count: num(row?.count) };
  }

  async latestStockQuote(symbol: string): Promise<{ priceMicros: number; at: number } | null> {
    const row = await this.#one<{ price_micros: string | number; at: string | number }>(
      'SELECT price_micros,at FROM stock_quotes WHERE symbol=$1 ORDER BY at DESC LIMIT 1',
      [symbol],
    );
    return row ? { priceMicros: num(row.price_micros), at: num(row.at) } : null;
  }

  async pruneStockQuotes(before: number): Promise<void> {
    await this.#all('DELETE FROM stock_quotes WHERE at<$1', [before]);
  }

  /** What each held symbol cost, from the buys that filled, for a portfolio answer. */
  async stockCostBySymbol(userRefHash: string): Promise<Array<{ symbol: string; usdcUnits: number }>> {
    const rows = await this.#all<{ symbol: string; units: string | number | null }>(
      "SELECT symbol, SUM(usdc_units) AS units FROM stock_attempts WHERE user_ref_hash=$1 AND outcome='bought' GROUP BY symbol ORDER BY symbol",
      [userRefHash],
    );
    return rows.map((row) => ({ symbol: row.symbol, usdcUnits: num(row.units) }));
  }

  async recordStockAttempt(input: {
    userRefHash: string;
    planId?: string | null;
    symbol: string;
    usdcUnits: number;
    network: 'sepolia' | 'mainnet';
    chain?: StockChain;
    outcome: 'bought' | 'refused' | 'failed' | 'skipped';
    reason: string;
    txHash?: string | null;
    tokensAtomic?: string | null;
    now?: number;
  }): Promise<StockAttempt> {
    const id = newId('att');
    const at = input.now ?? Date.now();
    await this.#all(
      `INSERT INTO stock_attempts(id,user_ref_hash,plan_id,symbol,usdc_units,network,chain,outcome,reason,tx_hash,tokens_atomic,at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, input.userRefHash, input.planId ?? null, input.symbol, input.usdcUnits, input.network, input.chain ?? 'base',
       input.outcome, input.reason, input.txHash ?? null, input.tokensAtomic ?? null, at],
    );
    const row = await this.#one<StockAttemptRow>('SELECT * FROM stock_attempts WHERE id=$1', [id]);
    return toStockAttempt(row as StockAttemptRow);
  }

  async stockAttempts(userRefHash: string, limit = 20): Promise<StockAttempt[]> {
    const rows = await this.#all<StockAttemptRow>(
      'SELECT * FROM stock_attempts WHERE user_ref_hash=$1 ORDER BY at DESC LIMIT $2',
      [userRefHash, limit],
    );
    return rows.map(toStockAttempt);
  }

  /** Every transfer out of a wallet is written down, both chains, whether it left or not. */
  async recordStockTransfer(input: {
    userRefHash: string;
    chain: StockChain;
    asset: string;
    to: string;
    amount: string;
    amountUnits: string;
    network: 'sepolia' | 'mainnet';
    symbol: string;
    txHash?: string | null;
    explorer?: string | null;
    outcome: 'sent' | 'failed';
    reason?: string | null;
    now?: number;
  }): Promise<StockTransfer> {
    const id = newId('xfr');
    await this.#all(
      `INSERT INTO stock_transfers(id,user_ref_hash,chain,asset,to_address,amount,amount_units,network,symbol,tx_hash,explorer,outcome,reason,at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id, input.userRefHash, input.chain, input.asset, input.to, input.amount, input.amountUnits, input.network,
       input.symbol, input.txHash ?? null, input.explorer ?? null, input.outcome, input.reason ?? null, input.now ?? Date.now()],
    );
    const row = await this.#one<StockTransferRow>('SELECT * FROM stock_transfers WHERE id=$1', [id]);
    return toStockTransfer(row as StockTransferRow);
  }

  async stockTransfers(userRefHash: string, options: { chain?: StockChain; limit?: number } = {}): Promise<StockTransfer[]> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const rows = options.chain
      ? await this.#all<StockTransferRow>(
          'SELECT * FROM stock_transfers WHERE user_ref_hash=$1 AND chain=$2 ORDER BY at DESC LIMIT $3',
          [userRefHash, options.chain, limit],
        )
      : await this.#all<StockTransferRow>(
          'SELECT * FROM stock_transfers WHERE user_ref_hash=$1 ORDER BY at DESC LIMIT $2',
          [userRefHash, limit],
        );
    return rows.map(toStockTransfer);
  }

  /** What a user has actually bought in the rolling week, refusals excluded. */
  /** The wallet one person trades from on one rail, once it exists. */
  async stockWallet(userRefHash: string, chain: StockChain): Promise<{ walletId: string; address: string } | null> {
    const row = await this.#one<{ wallet_id: string; address: string }>(
      'SELECT wallet_id,address FROM stock_wallets WHERE user_ref_hash=$1 AND chain=$2',
      [userRefHash, chain],
    );
    return row ? { walletId: row.wallet_id, address: row.address } : null;
  }

  /** Keep the first wallet a person is given; a later create never replaces it. */
  async saveStockWallet(input: {
    userRefHash: string;
    chain: StockChain;
    walletId: string;
    address: string;
    now?: number;
  }): Promise<{ walletId: string; address: string }> {
    await this.#all(
      `INSERT INTO stock_wallets(user_ref_hash,chain,wallet_id,address,created_at) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (user_ref_hash, chain) DO NOTHING`,
      [input.userRefHash, input.chain, input.walletId, input.address, input.now ?? Date.now()],
    );
    const row = await this.#one<{ wallet_id: string; address: string }>(
      'SELECT wallet_id,address FROM stock_wallets WHERE user_ref_hash=$1 AND chain=$2',
      [input.userRefHash, input.chain],
    );
    return { walletId: row?.wallet_id ?? input.walletId, address: row?.address ?? input.address };
  }

  /**
   * The passkey a person enrolled for one domain, if any. Without a domain,
   * any passkey of theirs (one saved before domains were recorded has none).
   */
  async stockPasskey(userRefHash: string, rpId?: string): Promise<StoredPasskey | null> {
    if (rpId === undefined) {
      const row = await this.#one<PasskeyRow>(
        `SELECT ${PASSKEY_COLUMNS} FROM stock_passkeys WHERE user_ref_hash=$1 ORDER BY created_at ASC LIMIT 1`,
        [userRefHash],
      );
      return row ? toPasskey(row) : null;
    }
    const row = await this.#one<PasskeyRow>(
      `SELECT ${PASSKEY_COLUMNS} FROM stock_passkeys WHERE user_ref_hash=$1 AND rp_id=$2 ORDER BY created_at ASC LIMIT 1`,
      [userRefHash, rpId],
    );
    return row ? toPasskey(row) : null;
  }

  /** Every passkey a person has enrolled, one per domain, oldest first. */
  async stockPasskeys(userRefHash: string): Promise<StoredPasskey[]> {
    const rows = await this.#all<PasskeyRow>(
      `SELECT ${PASSKEY_COLUMNS} FROM stock_passkeys WHERE user_ref_hash=$1 ORDER BY created_at ASC`,
      [userRefHash],
    );
    return rows.map(toPasskey);
  }

  /** The passkey an assertion names, when it belongs to this person. */
  async stockPasskeyByCredential(userRefHash: string, credentialId: string): Promise<StoredPasskey | null> {
    const row = await this.#one<PasskeyRow>(
      `SELECT ${PASSKEY_COLUMNS} FROM stock_passkeys WHERE user_ref_hash=$1 AND credential_id=$2 LIMIT 1`,
      [userRefHash, credentialId],
    );
    return row ? toPasskey(row) : null;
  }

  /**
   * Enrol a passkey for one domain. It never replaces an existing one: two
   * enrollments that raced each other, or a link replayed after the person
   * already enrolled, must not overwrite the passkey that is there. Returns
   * false when the person already has one on this domain.
   */
  async saveStockPasskey(input: {
    userRefHash: string;
    /** The site (RP ID) the passkey was made on. Empty only for one saved before domains were recorded. */
    rpId?: string;
    credentialId: string;
    publicKey: Uint8Array;
    counter: number;
    transports: readonly string[];
    now?: number;
  }): Promise<boolean> {
    // Saving the passkey and retiring any legacy row is one write: a process
    // that dies between them would otherwise leave the old passkey working.
    return this.#tx(async () => {
      const rows = await this.#all<{ credential_id: string }>(
        `INSERT INTO stock_passkeys(user_ref_hash,rp_id,credential_id,public_key,counter,transports,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (user_ref_hash, rp_id) DO NOTHING
         RETURNING credential_id`,
        [
          input.userRefHash,
          input.rpId ?? '',
          input.credentialId,
          Buffer.from(input.publicKey),
          input.counter,
          input.transports.join(','),
          input.now ?? Date.now(),
        ],
      );
      if (rows.length === 0) return false;
      if ((input.rpId ?? '') !== '') {
        await this.#all("DELETE FROM stock_passkeys WHERE user_ref_hash=$1 AND rp_id=''", [input.userRefHash]);
      }
      return true;
    });
  }

  /**
   * Replace the passkey on a domain after a new one verified against a live
   * reset authorization. Only called by that path, never by a plain enrollment.
   */
  async replaceStockPasskey(input: {
    userRefHash: string;
    rpId: string;
    credentialId: string;
    publicKey: Uint8Array;
    counter: number;
    transports: readonly string[];
    now?: number;
  }): Promise<boolean> {
    return this.#tx(async () => {
      const rows = await this.#all<{ credential_id: string }>(
        `UPDATE stock_passkeys
            SET credential_id=$3, public_key=$4, counter=$5, transports=$6, created_at=$7
          WHERE user_ref_hash=$1 AND rp_id=$2
          RETURNING credential_id`,
        [
          input.userRefHash,
          input.rpId,
          input.credentialId,
          Buffer.from(input.publicKey),
          input.counter,
          input.transports.join(','),
          input.now ?? Date.now(),
        ],
      );
      if (rows.length === 0) return false;
      if (input.rpId !== '') {
        await this.#all("DELETE FROM stock_passkeys WHERE user_ref_hash=$1 AND rp_id=''", [input.userRefHash]);
      }
      return true;
    });
  }

  /**
   * Authorize one replacement of the passkey on a domain from one signed link.
   * It expires on its own and is spent by the first enrollment that verifies,
   * so the link alone never deletes the passkey a person still holds. A link
   * that spent its replacement cannot re-arm itself: a fresh link is needed.
   * Returns `authorized` when this call armed it, `pending` when a live
   * authorization already stood (never extended), and `used` when this same
   * link already spent its one replacement.
   */
  async authorizePasskeyReset(
    userRefHash: string,
    rpId: string,
    expiresAt: number,
    linkHash: string,
    now = Date.now(),
  ): Promise<'authorized' | 'pending' | 'used'> {
    // Arm it when none was live (missing, expired, or spent by another link).
    const armed = await this.#all<{ rp_id: string }>(
      `UPDATE stock_passkey_resets SET authorized_at=$3, expires_at=$4, used_at=NULL, link_hash=$5
        WHERE user_ref_hash=$1 AND rp_id=$2
          AND ((used_at IS NULL AND expires_at <= $3) OR (used_at IS NOT NULL AND link_hash IS DISTINCT FROM $5))
        RETURNING rp_id`,
      [userRefHash, rpId, now, expiresAt, linkHash],
    );
    if (armed.length > 0) return 'authorized';
    const inserted = await this.#all<{ rp_id: string }>(
      `INSERT INTO stock_passkey_resets(user_ref_hash,rp_id,authorized_at,expires_at,used_at,link_hash) VALUES($1,$2,$3,$4,NULL,$5)
       ON CONFLICT (user_ref_hash, rp_id) DO NOTHING
       RETURNING rp_id`,
      [userRefHash, rpId, now, expiresAt, linkHash],
    );
    if (inserted.length > 0) return 'authorized';
    const row = await this.#one<{ expires_at: string | number; used_at: string | number | null; link_hash: string | null }>(
      'SELECT expires_at,used_at,link_hash FROM stock_passkey_resets WHERE user_ref_hash=$1 AND rp_id=$2',
      [userRefHash, rpId],
    );
    if (row === undefined) return 'pending';
    const used = row.used_at !== null && row.used_at !== undefined;
    if (used && row.link_hash === linkHash) return 'used';
    return 'pending';
  }

  /**
   * Whether a live reset authorization exists for this domain, armed by this
   * same signed link when a link hash is named: another link cannot spend it.
   */
  async passkeyResetPending(userRefHash: string, rpId: string, now = Date.now(), linkHash?: string): Promise<boolean> {
    const row = await this.#one<{ expires_at: string | number; used_at: string | number | null; link_hash: string | null }>(
      'SELECT expires_at,used_at,link_hash FROM stock_passkey_resets WHERE user_ref_hash=$1 AND rp_id=$2',
      [userRefHash, rpId],
    );
    if (row === undefined || (row.used_at !== null && row.used_at !== undefined)) return false;
    if (linkHash !== undefined && row.link_hash !== linkHash) return false;
    return num(row.expires_at) > now;
  }

  /**
   * Spend the reset authorization once; false when none was live, another call
   * spent it, or another signed link armed it.
   */
  async claimPasskeyReset(userRefHash: string, rpId: string, now = Date.now(), linkHash?: string): Promise<boolean> {
    const rows = await this.#all<{ rp_id: string }>(
      `UPDATE stock_passkey_resets SET used_at=$3
        WHERE user_ref_hash=$1 AND rp_id=$2 AND used_at IS NULL AND expires_at > $3
          AND ($4::text IS NULL OR link_hash = $4)
        RETURNING rp_id`,
      [userRefHash, rpId, now, linkHash ?? null],
    );
    return rows.length > 0;
  }

  /**
   * Keep the counter a passkey reports, so a replayed assertion is refused.
   */
  async bumpStockPasskey(userRefHash: string, counter: number, credentialId?: string): Promise<void> {
    if (credentialId === undefined) {
      await this.#all('UPDATE stock_passkeys SET counter=$2 WHERE user_ref_hash=$1', [userRefHash, counter]);
      return;
    }
    await this.#all('UPDATE stock_passkeys SET counter=$2 WHERE user_ref_hash=$1 AND credential_id=$3', [userRefHash, counter, credentialId]);
  }

  /**
   * A passkey saved before domains were recorded answers every domain; once the
   * person enrols a fresh passkey for a real domain the legacy row is revoked so
   * it never lives on beside it.
   */
  async revokeLegacyStockPasskeys(userRefHash: string): Promise<void> {
    await this.#all("DELETE FROM stock_passkeys WHERE user_ref_hash=$1 AND rp_id=''", [userRefHash]);
  }

  /** Drop the passkey a person enrolled for one domain, or the one named by its credential. */
  async removeStockPasskey(userRefHash: string, rpId: string, credentialId?: string): Promise<boolean> {
    const rows = credentialId === undefined
      ? await this.#all<{ credential_id: string }>(
        'DELETE FROM stock_passkeys WHERE user_ref_hash=$1 AND rp_id=$2 RETURNING credential_id',
        [userRefHash, rpId],
      )
      : await this.#all<{ credential_id: string }>(
        'DELETE FROM stock_passkeys WHERE user_ref_hash=$1 AND credential_id=$2 RETURNING credential_id',
        [userRefHash, credentialId],
      );
    return rows.length > 0;
  }

  /** One ceremony in flight, valid for a couple of minutes. */
  async saveStockChallenge(input: {
    id: string;
    userRefHash: string;
    kind: 'register' | 'approve';
    challenge: string;
    subject: string | null;
    expiresAt: number;
  }): Promise<void> {
    await this.#all(
      `INSERT INTO stock_challenges(id,user_ref_hash,kind,challenge,subject,expires_at,used) VALUES($1,$2,$3,$4,$5,$6,0)`,
      [input.id, input.userRefHash, input.kind, input.challenge, input.subject, input.expiresAt],
    );
  }

  /** Consume a challenge once: an assertion that arrives twice is refused. */
  async takeStockChallenge(
    id: string,
    userRefHash: string,
    now = Date.now(),
  ): Promise<{ kind: string; challenge: string; subject: string | null } | null> {
    const row = await this.#one<{ kind: string; challenge: string; subject: string | null; expires_at: string | number; used: string | number }>(
      'SELECT kind,challenge,subject,expires_at,used FROM stock_challenges WHERE id=$1 AND user_ref_hash=$2',
      [id, userRefHash],
    );
    if (!row || num(row.used) !== 0 || num(row.expires_at) <= now) return null;
    await this.#all('UPDATE stock_challenges SET used=1 WHERE id=$1', [id]);
    return { kind: row.kind, challenge: row.challenge, subject: row.subject };
  }

  /** A passkey approval of one exact transfer, waiting for the send to claim it. */
  async saveSendApproval(userRefHash: string, termsHash: string, now = Date.now()): Promise<void> {
    await this.#all(
      `INSERT INTO stock_send_approvals(user_ref_hash,terms_hash,approved_at,used_at) VALUES($1,$2,$3,NULL)
       ON CONFLICT (user_ref_hash, terms_hash) DO UPDATE SET approved_at=$3, used_at=NULL`,
      [userRefHash, termsHash, now],
    );
  }

  /**
   * Claim an approval for this exact transfer. It is spent on the first send, so
   * holding the URL lets nobody replay it, and it only lives for the window the
   * person saw on the page.
   */
  async claimSendApproval(userRefHash: string, termsHash: string, windowMs: number, now = Date.now()): Promise<boolean> {
    const row = await this.#one<{ approved_at: string | number }>(
      'SELECT approved_at FROM stock_send_approvals WHERE user_ref_hash=$1 AND terms_hash=$2 AND used_at IS NULL',
      [userRefHash, termsHash],
    );
    if (!row || num(row.approved_at) + windowMs <= now) return false;
    await this.#all(
      'UPDATE stock_send_approvals SET used_at=$3 WHERE user_ref_hash=$1 AND terms_hash=$2 AND used_at IS NULL',
      [userRefHash, termsHash, now],
    );
    return true;
  }

  /**
   * A browser session a person established, encrypted before it reaches here.
   * The row holds ciphertext only: the key lives in the environment, so a dump
   * of this table is not a set of logins.
   */
  async saveBrowserSession(
    session: {
      userId: string;
      city: string;
      device: string;
      iv: string;
      tag: string;
      data: string;
      savedAt: number;
      expiresAt: number;
    },
  ): Promise<void> {
    await this.#all(
      `INSERT INTO browser_sessions(user_id,city,device,iv,tag,data,saved_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id) DO UPDATE SET city=$2, device=$3, iv=$4, tag=$5, data=$6, saved_at=$7, expires_at=$8`,
      [session.userId, session.city, session.device, session.iv, session.tag, session.data, session.savedAt, session.expiresAt],
    );
  }

  async browserSession(userId: string): Promise<{
    city: string;
    device: string;
    iv: string;
    tag: string;
    data: string;
    savedAt: number;
    expiresAt: number;
  } | null> {
    const row = await this.#one<{
      city: string;
      device: string;
      iv: string;
      tag: string;
      data: string;
      saved_at: string | number;
      expires_at: string | number;
    }>('SELECT city,device,iv,tag,data,saved_at,expires_at FROM browser_sessions WHERE user_id=$1', [userId]);
    if (!row) return null;
    return {
      city: row.city,
      device: row.device,
      iv: row.iv,
      tag: row.tag,
      data: row.data,
      savedAt: num(row.saved_at),
      expiresAt: num(row.expires_at),
    };
  }

  /** A store connection a person authorized, encrypted before it reaches here. */
  async saveOauthConnection(connection: {
    userRefHash: string;
    provider: string;
    iv: string;
    tag: string;
    data: string;
    savedAt: number;
    expiresAt: number;
  }): Promise<void> {
    await this.#all(
      `INSERT INTO oauth_connections(user_ref_hash,provider,iv,tag,data,saved_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (user_ref_hash, provider) DO UPDATE SET iv=$3, tag=$4, data=$5, saved_at=$6, expires_at=$7`,
      [connection.userRefHash, connection.provider, connection.iv, connection.tag, connection.data, connection.savedAt, connection.expiresAt],
    );
  }

  async oauthConnection(userRefHash: string, provider: string): Promise<{
    iv: string;
    tag: string;
    data: string;
    savedAt: number;
    expiresAt: number;
  } | null> {
    const row = await this.#one<{
      iv: string;
      tag: string;
      data: string;
      saved_at: string | number;
      expires_at: string | number;
    }>('SELECT iv,tag,data,saved_at,expires_at FROM oauth_connections WHERE user_ref_hash=$1 AND provider=$2', [userRefHash, provider]);
    if (!row) return null;
    return { iv: row.iv, tag: row.tag, data: row.data, savedAt: num(row.saved_at), expiresAt: num(row.expires_at) };
  }

  async deleteOauthConnection(userRefHash: string, provider: string): Promise<boolean> {
    const row = await this.#one<{ provider: string }>(
      'DELETE FROM oauth_connections WHERE user_ref_hash=$1 AND provider=$2 RETURNING provider',
      [userRefHash, provider],
    );
    return row !== undefined;
  }

  async deleteBrowserSession(userId: string): Promise<boolean> {
    const row = await this.#one<{ user_id: string }>(
      'DELETE FROM browser_sessions WHERE user_id=$1 RETURNING user_id',
      [userId],
    );
    return row !== undefined;
  }

  /** Drop every session that has run out, so a lapsed login leaves nothing behind. */
  async purgeBrowserSessions(now = Date.now()): Promise<number> {
    const rows = await this.#all<{ user_id: string }>(
      'DELETE FROM browser_sessions WHERE expires_at<=$1 RETURNING user_id',
      [now],
    );
    return rows.length;
  }

  /** The passkey a person enrolled for approving transfers, if any. */
  async stockLimits(userRefHash: string): Promise<StoredStockLimits | null> {
    const row = await this.#one<{
      buy_per_usd: string;
      buy_weekly_usd: string;
      send_usdc: string;
      shop_per_order: string;
      send_eth: string;
      send_sol: string;
      currency: string;
      updated_at: string | number;
    }>('SELECT buy_per_usd,buy_weekly_usd,send_usdc,shop_per_order,send_eth,send_sol,currency,updated_at FROM stock_limits WHERE user_ref_hash=$1', [userRefHash]);
    if (!row) return null;
    return {
      buy_per_usd: row.buy_per_usd,
      buy_weekly_usd: row.buy_weekly_usd,
      send_usdc: row.send_usdc,
      shop_per_order: row.shop_per_order,
      send_eth: row.send_eth,
      send_sol: row.send_sol,
      currency: row.currency === 'USD' ? 'USD' : 'NGN',
      updated_at: num(row.updated_at),
    };
  }

  /** Replace a person's limits in one statement, so no half-set row is ever read. */
  async saveStockLimits(input: StoredStockLimits & { userRefHash: string }): Promise<void> {
    await this.#all(
      `INSERT INTO stock_limits(user_ref_hash,buy_per_usd,buy_weekly_usd,send_usdc,shop_per_order,send_eth,send_sol,currency,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (user_ref_hash) DO UPDATE SET buy_per_usd=$2,buy_weekly_usd=$3,send_usdc=$4,shop_per_order=$5,send_eth=$6,send_sol=$7,currency=$8,updated_at=$9`,
      [input.userRefHash, input.buy_per_usd, input.buy_weekly_usd, input.send_usdc, input.shop_per_order, input.send_eth, input.send_sol, input.currency, input.updated_at],
    );
  }

  async stockSpentSince(userRefHash: string, since: number): Promise<number> {
    const row = await this.#one<{ units: string | number | null }>(
      "SELECT COALESCE(SUM(usdc_units),0) AS units FROM stock_attempts WHERE user_ref_hash=$1 AND outcome='bought' AND at>=$2",
      [userRefHash, since],
    );
    return num(row?.units);
  }

  async addStockPosition(userRefHash: string, symbol: string, tokensAtomic: string, now = Date.now()): Promise<void> {
    const existing = await this.#one<{ tokens_atomic: string }>(
      'SELECT tokens_atomic FROM stock_positions WHERE user_ref_hash=$1 AND symbol=$2',
      [userRefHash, symbol],
    );
    let total: bigint;
    try {
      total = BigInt(existing?.tokens_atomic ?? '0') + BigInt(tokensAtomic);
    } catch {
      throw new CommerceError('invalid_input', 'token amounts must be whole atomic units');
    }
    await this.#all(
      `INSERT INTO stock_positions(user_ref_hash,symbol,tokens_atomic,updated_at) VALUES($1,$2,$3,$4)
       ON CONFLICT(user_ref_hash,symbol) DO UPDATE SET tokens_atomic=excluded.tokens_atomic, updated_at=excluded.updated_at`,
      [userRefHash, symbol, total.toString(), now],
    );
  }

  async stockPositions(userRefHash: string): Promise<Array<{ symbol: string; tokensAtomic: string; updatedAt: number }>> {
    const rows = await this.#all<{ symbol: string; tokens_atomic: string; updated_at: string | number }>(
      'SELECT symbol,tokens_atomic,updated_at FROM stock_positions WHERE user_ref_hash=$1 ORDER BY symbol',
      [userRefHash],
    );
    return rows.map((row) => ({ symbol: row.symbol, tokensAtomic: row.tokens_atomic, updatedAt: num(row.updated_at) }));
  }

  /**
   * Remember a vault session against the person who asked for it. Agentcard's
   * webhook names only the session, so this row is how the event finds its person.
   */
  async rememberVaultSession(input: {
    id: string;
    userRefHash: string;
    status: string;
    testMode: boolean;
    createdAt: number;
    expiresAt: number;
  }): Promise<void> {
    await this.#all(
      `INSERT INTO vault_sessions(id,user_ref_hash,status,test_mode,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status=excluded.status`,
      [input.id, input.userRefHash, input.status, input.testMode ? 1 : 0, input.createdAt, input.expiresAt],
    );
  }

  async vaultSession(id: string): Promise<{
    userRefHash: string; status: string; testMode: boolean; expiresAt: number;
    userId: string | null; linkedAt: number | null;
  } | null> {
    const row = await this.#one<{
      user_ref_hash: string; status: string; test_mode: number; expires_at: string | number;
      user_id: string | null; linked_at: string | number | null;
    }>('SELECT user_ref_hash,status,test_mode,expires_at,user_id,linked_at FROM vault_sessions WHERE id=$1', [id]);
    if (!row) return null;
    return {
      userRefHash: row.user_ref_hash,
      status: row.status,
      testMode: Number(row.test_mode) === 1,
      expiresAt: num(row.expires_at),
      userId: row.user_id,
      linkedAt: row.linked_at === null ? null : num(row.linked_at),
    };
  }

  /** The session keeps the user id it was given, so a link known from a webhook needs no second call. */
  async markVaultSessionLinked(id: string, userId: string, now = Date.now()): Promise<void> {
    await this.#all("UPDATE vault_sessions SET status='linked', user_id=$2, linked_at=$3 WHERE id=$1", [id, userId, now]);
  }

  /** One stored card per person: storing another replaces it, never adds a second. */
  async linkVaultUser(input: { userRefHash: string; userId: string; testMode: boolean; at?: number }): Promise<void> {
    const at = input.at ?? Date.now();
    await this.#all(
      `INSERT INTO vault_users(user_ref_hash,user_id,test_mode,linked_at) VALUES($1,$2,$3,$4)
       ON CONFLICT (user_ref_hash) DO UPDATE SET user_id=excluded.user_id,test_mode=excluded.test_mode,linked_at=excluded.linked_at`,
      [input.userRefHash, input.userId, input.testMode ? 1 : 0, at],
    );
  }

  async vaultUser(userRefHash: string): Promise<{ userId: string; testMode: boolean; linkedAt: number } | null> {
    const row = await this.#one<{ user_id: string; test_mode: number; linked_at: string | number }>(
      'SELECT user_id,test_mode,linked_at FROM vault_users WHERE user_ref_hash=$1',
      [userRefHash],
    );
    if (!row) return null;
    return { userId: row.user_id, testMode: Number(row.test_mode) === 1, linkedAt: num(row.linked_at) };
  }

  /**
   * A Crossmint saved card (the payment method id Crossmint returned) a person linked, kept apart
   * from the other vaults' user ids. Every card the person saved is kept in
   * `crossmint_payment_methods`; `crossmint_cards` names the one to pay with next,
   * so the newest card is the default and an older one can be picked again.
   */
  async linkCrossmintCard(input: {
    userRefHash: string;
    paymentMethodId: string;
    at?: number;
    /** The email and country the card was registered for Order Intents under. */
    email?: string;
    countryCode?: string;
    /** What the card calls itself, so the person can tell two cards apart. */
    brand?: string;
    last4?: string;
    expMonth?: number;
    expYear?: number;
  }): Promise<void> {
    const at = input.at ?? Date.now();
    const email = input.email ?? null;
    const countryCode = input.countryCode ?? null;
    await this.#all(
      `INSERT INTO crossmint_payment_methods(user_ref_hash,payment_method_id,linked_at,brand,last4,exp_month,exp_year,email,country_code)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (user_ref_hash, payment_method_id) DO UPDATE SET linked_at=excluded.linked_at,
         brand=COALESCE(excluded.brand, crossmint_payment_methods.brand),
         last4=COALESCE(excluded.last4, crossmint_payment_methods.last4),
         exp_month=COALESCE(excluded.exp_month, crossmint_payment_methods.exp_month),
         exp_year=COALESCE(excluded.exp_year, crossmint_payment_methods.exp_year),
         email=COALESCE(excluded.email, crossmint_payment_methods.email),
         country_code=COALESCE(excluded.country_code, crossmint_payment_methods.country_code)`,
      [input.userRefHash, input.paymentMethodId, at, input.brand ?? null, input.last4 ?? null, input.expMonth ?? null, input.expYear ?? null, email, countryCode],
    );
    await this.#all(
      `INSERT INTO crossmint_cards(user_ref_hash,payment_method_id,linked_at,email,country_code) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (user_ref_hash) DO UPDATE SET payment_method_id=excluded.payment_method_id,linked_at=excluded.linked_at,
         email=COALESCE(excluded.email, crossmint_cards.email), country_code=COALESCE(excluded.country_code, crossmint_cards.country_code)`,
      [input.userRefHash, input.paymentMethodId, at, email, countryCode],
    );
  }

  /** The newest person to save a card in the Crossmint vault, for the daily checkout smoke. */
  async latestCrossmintCardUser(): Promise<string | null> {
    const row = await this.#one<{ user_ref_hash: string }>(
      'SELECT user_ref_hash FROM crossmint_cards ORDER BY linked_at DESC LIMIT 1',
    );
    return row?.user_ref_hash ?? null;
  }

  /** The card a person's next Crossmint purchase pays with: the one they picked last. */
  async crossmintCard(userRefHash: string): Promise<{ paymentMethodId: string; linkedAt: number; email: string | null; countryCode: string | null } | null> {
    const row = await this.#one<{ payment_method_id: string; linked_at: string | number; email: string | null; country_code: string | null }>(
      'SELECT payment_method_id,linked_at,email,country_code FROM crossmint_cards WHERE user_ref_hash=$1',
      [userRefHash],
    );
    if (!row) return null;
    return {
      paymentMethodId: row.payment_method_id,
      linkedAt: num(row.linked_at),
      email: row.email ?? null,
      countryCode: row.country_code ?? null,
    };
  }

  /** Every card a person saved in the Crossmint vault, newest first. */
  async crossmintCards(userRefHash: string): Promise<Array<{
    paymentMethodId: string;
    linkedAt: number;
    brand: string | null;
    last4: string | null;
    expMonth: number | null;
    expYear: number | null;
  }>> {
    const rows = await this.#all<{
      payment_method_id: string;
      linked_at: string | number;
      brand: string | null;
      last4: string | null;
      exp_month: string | number | null;
      exp_year: string | number | null;
    }>(
      'SELECT payment_method_id,linked_at,brand,last4,exp_month,exp_year FROM crossmint_payment_methods WHERE user_ref_hash=$1 ORDER BY linked_at DESC',
      [userRefHash],
    );
    return rows.map((row) => ({
      paymentMethodId: row.payment_method_id,
      linkedAt: num(row.linked_at),
      brand: row.brand ?? null,
      last4: row.last4 ?? null,
      expMonth: row.exp_month === null || row.exp_month === undefined ? null : num(row.exp_month),
      expYear: row.exp_year === null || row.exp_year === undefined ? null : num(row.exp_year),
    }));
  }

  /**
   * Pick which saved card pays next. Only a card already saved for this person
   * can become the default; anything else changes nothing and says so.
   */
  async setCrossmintCard(userRefHash: string, paymentMethodId: string, at = Date.now()): Promise<boolean> {
    const rows = await this.#all<{ payment_method_id: string }>(
      `INSERT INTO crossmint_cards(user_ref_hash,payment_method_id,linked_at,email,country_code)
       SELECT $1,$2,$3,m.email,m.country_code FROM crossmint_payment_methods m
        WHERE m.user_ref_hash=$1 AND m.payment_method_id=$2
       ON CONFLICT (user_ref_hash) DO UPDATE SET payment_method_id=excluded.payment_method_id, linked_at=excluded.linked_at,
         email=COALESCE(excluded.email, crossmint_cards.email), country_code=COALESCE(excluded.country_code, crossmint_cards.country_code)
       RETURNING payment_method_id`,
      [userRefHash, paymentMethodId, at],
    );
    return rows.length > 0;
  }

  /**
   * Remove one saved card from a person's list. If it was the card Bailey paid
   * with next, the newest card left takes its place; with none left, there is
   * no default at all.
   */
  async unlinkCrossmintCard(userRefHash: string, paymentMethodId: string): Promise<boolean> {
    const removed = await this.#all<{ payment_method_id: string }>(
      'DELETE FROM crossmint_payment_methods WHERE user_ref_hash=$1 AND payment_method_id=$2 RETURNING payment_method_id',
      [userRefHash, paymentMethodId],
    );
    if (removed.length === 0) return false;
    const next = await this.#one<{ payment_method_id: string; linked_at: string | number }>(
      'SELECT payment_method_id,linked_at FROM crossmint_payment_methods WHERE user_ref_hash=$1 ORDER BY linked_at DESC LIMIT 1',
      [userRefHash],
    );
    if (next === undefined) {
      await this.#all('DELETE FROM crossmint_cards WHERE user_ref_hash=$1 AND payment_method_id=$2', [userRefHash, paymentMethodId]);
    } else {
      await this.#all(
        `UPDATE crossmint_cards SET payment_method_id=$2, linked_at=$3,
           email=COALESCE((SELECT email FROM crossmint_payment_methods m WHERE m.user_ref_hash=$1 AND m.payment_method_id=$2), email),
           country_code=COALESCE((SELECT country_code FROM crossmint_payment_methods m WHERE m.user_ref_hash=$1 AND m.payment_method_id=$2), country_code)
         WHERE user_ref_hash=$1 AND payment_method_id=$4`,
        [userRefHash, next.payment_method_id, num(next.linked_at), paymentMethodId],
      );
    }
    return true;
  }

  /** The cap a person set on their card in the vault: their own number, or nothing yet. */
  async vaultCardLimit(userRefHash: string): Promise<{ perDay: string; preset: string; summary: string; updatedAt: number } | null> {
    const row = await this.#one<{ per_day: string; preset: string; summary: string; updated_at: string | number }>(
      'SELECT per_day,preset,summary,updated_at FROM vault_card_limits WHERE user_ref_hash=$1',
      [userRefHash],
    );
    if (!row) return null;
    return { perDay: row.per_day, preset: row.preset, summary: row.summary, updatedAt: num(row.updated_at) };
  }

  async saveVaultCardLimit(input: { userRefHash: string; perDay: string; preset: string; summary: string; at?: number }): Promise<void> {
    await this.#all(
      `INSERT INTO vault_card_limits(user_ref_hash,per_day,preset,summary,updated_at) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (user_ref_hash) DO UPDATE SET per_day=$2,preset=$3,summary=$4,updated_at=$5`,
      [input.userRefHash, input.perDay, input.preset, input.summary, input.at ?? Date.now()],
    );
  }

  /** The newest vault link a person opened that has not linked yet, so a page can ask once more. */
  async pendingVaultSession(userRefHash: string, now = Date.now()): Promise<string | null> {
    const row = await this.#one<{ id: string }>(
      'SELECT id FROM vault_sessions WHERE user_ref_hash=$1 AND user_id IS NULL AND expires_at>=$2 ORDER BY created_at DESC LIMIT 1',
      [userRefHash, now],
    );
    return row?.id ?? null;
  }

  /** A repeat grant, asked for by the agent and waiting on the person's passkey. */
  async createRepeatGrant(input: {
    userRefHash: string;
    merchant: string;
    itemId: string;
    title: string;
    quantity: number;
    maxPerOrderUnits: number;
    currency: string;
    maxRuns: number;
    termsHash: string;
    expiresAt: number;
    now?: number;
  }): Promise<RepeatGrant> {
    const at = input.now ?? Date.now();
    const id = newId('rgr');
    await this.#all(
      `INSERT INTO repeat_grants(id,user_ref_hash,merchant,item_id,title,quantity,max_per_order_units,currency,
         max_runs,runs_used,terms_hash,status,approved_at,approval_challenge,created_at,expires_at,revoked_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,'pending_approval',NULL,NULL,$11,$12,NULL)`,
      [id, input.userRefHash, input.merchant, input.itemId, input.title, input.quantity,
       input.maxPerOrderUnits, input.currency, input.maxRuns, input.termsHash, at, input.expiresAt],
    );
    return this.repeatGrant(id);
  }

  async repeatGrant(id: string): Promise<RepeatGrant> {
    const row = await this.#one<RepeatGrantRow>('SELECT * FROM repeat_grants WHERE id=$1', [id]);
    if (!row) throw new CommerceError('not_found', 'no such repeat grant');
    return toRepeatGrant(row);
  }

  async repeatGrants(userRefHash: string): Promise<RepeatGrant[]> {
    const rows = await this.#all<RepeatGrantRow>('SELECT * FROM repeat_grants WHERE user_ref_hash=$1 ORDER BY created_at DESC', [userRefHash]);
    return rows.map(toRepeatGrant);
  }

  /** The person's passkey approval, recorded once, over the exact terms they saw. */
  async approveRepeatGrant(input: { id: string; userRefHash: string; challengeId: string; termsHash: string; at?: number }): Promise<RepeatGrant> {
    const at = input.at ?? Date.now();
    const grant = await this.repeatGrant(input.id);
    if (grant.userRefHash !== input.userRefHash) throw new CommerceError('not_found', 'no such repeat grant');
    if (grant.termsHash !== input.termsHash) {
      throw new CommerceError('approval_changed', 'the grant terms changed since the link was sent; nothing was approved');
    }
    if (grant.status === 'revoked') throw new CommerceError('conflict', 'this repeat grant was revoked');
    if (grant.status === 'active') return grant;
    if (grant.expiresAt <= at) throw new CommerceError('quote_expired', 'this repeat grant request has expired; ask for a fresh one');
    await this.#all(
      "UPDATE repeat_grants SET status='active', approved_at=$1, approval_challenge=$2 WHERE id=$3 AND status='pending_approval'",
      [at, input.challengeId, input.id],
    );
    return this.repeatGrant(input.id);
  }

  /** Count one repeat order against the grant, refusing past its runs or expiry. */
  async useRepeatGrant(id: string, now = Date.now()): Promise<RepeatGrant> {
    const grant = await this.repeatGrant(id);
    if (grant.status !== 'active') {
      throw new CommerceError('approval_required', 'this repeat grant is not active; the person has not approved it');
    }
    if (grant.expiresAt <= now) {
      throw new CommerceError('approval_required', 'this repeat grant has expired; ask the person to approve a fresh one');
    }
    if (grant.runsUsed >= grant.maxRuns) {
      throw new CommerceError('approval_required', 'this repeat grant has no orders left; ask the person to approve a fresh one');
    }
    const changed = await this.#all<{ id: string }>(
      "UPDATE repeat_grants SET runs_used=runs_used+1 WHERE id=$1 AND status='active' AND runs_used<max_runs AND expires_at>$2 RETURNING id",
      [id, now],
    );
    if (changed.length === 0) {
      throw new CommerceError('approval_required', 'this repeat grant has no orders left; ask the person to approve a fresh one');
    }
    return this.repeatGrant(id);
  }

  async revokeRepeatGrant(id: string, now = Date.now()): Promise<RepeatGrant> {
    await this.#all("UPDATE repeat_grants SET status='revoked', revoked_at=$1 WHERE id=$2 AND status<>'revoked'", [now, id]);
    return this.repeatGrant(id);
  }

  /** Deliveries are at least once, so a repeat is recognised before it is acted on. */
  async webhookEventSeen(id: string): Promise<boolean> {
    return Boolean(await this.#one<{ id: string }>('SELECT id FROM webhook_events WHERE id=$1', [id]));
  }

  async recordWebhookEvent(id: string, source: string, now = Date.now()): Promise<void> {
    await this.#all(
      'INSERT INTO webhook_events(id,source,received_at) VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING',
      [id, source, now],
    );
  }

  /** Where a person is, remembered between searches so they are not asked again. */
  async userLocation(userRefHash: string): Promise<UserLocation | null> {
    const row = await this.#one<{ country: string; city: string; state: string; area: string; address: string }>(
      'SELECT country,city,state,area,address FROM user_locations WHERE user_ref_hash=$1',
      [userRefHash],
    );
    if (!row) return null;
    return { country: row.country, city: row.city, state: row.state, area: row.area, address: row.address };
  }

  /** Save what the person said about where they are; fields they did not name keep their saved value. */
  async saveUserLocation(input: { userRefHash: string; location: Partial<UserLocation>; at?: number }): Promise<UserLocation> {
    const current = (await this.userLocation(input.userRefHash)) ?? { country: '', city: '', state: '', area: '', address: '' };
    const pick = (next: string | undefined, saved: string): string => {
      const value = (next ?? '').trim();
      return value === '' ? saved : value;
    };
    const next: UserLocation = {
      country: pick(input.location.country, current.country),
      city: pick(input.location.city, current.city),
      state: pick(input.location.state, current.state),
      area: pick(input.location.area, current.area),
      address: pick(input.location.address, current.address),
    };
    await this.#all(
      `INSERT INTO user_locations(user_ref_hash,country,city,state,area,address,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (user_ref_hash) DO UPDATE SET country=excluded.country,city=excluded.city,state=excluded.state,area=excluded.area,address=excluded.address,updated_at=excluded.updated_at`,
      [input.userRefHash, next.country, next.city, next.state, next.area, next.address, input.at ?? Date.now()],
    );
    return next;
  }
}

/** The one shape an API key takes, so every place that mints one mints the same thing. */
function mintApiKey(): string {
  return `bc_live_${randomBytes(24).toString('base64url')}`;
}

function hashKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('base64url');
}
