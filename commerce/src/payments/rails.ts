/**
 * Payment rails behind one interface.
 *
 * Two kinds live here, because the processors and merchants fail differently:
 *
 * - `PaystackRail` and `FlutterwaveRail` ask the processor's own API for the
 *   transfer instruction and for the verdict. Test mode proved that scraping
 *   their checkout pages cannot work: Paystack's hosted page answers a headless
 *   browser with a Cloudflare bot check, and Flutterwave's is a client-rendered
 *   app that shows no account details in the DOM.
 * - `BankTransferRail` reads a transfer instruction off a merchant's own
 *   checkout page, for merchants that show one and have no API of their own.
 *
 * Nothing here holds funds. An amount always comes from the processor or the
 * page, is compared against the quote in integer units, and never from what a
 * model asked for.
 */
import type { Money } from '../core/money.ts';
import { formatMoney, moneyFromUnits, parseMoney } from '../core/money.ts';
import { CommerceError } from '../core/errors.ts';
import type { Run } from '../browser/session.ts';

export type RailId = 'bank_transfer' | 'paystack' | 'flutterwave' | 'card_vault';

export interface TransferDetails {
  readonly rail: RailId;
  readonly bank: string;
  /** Null when the processor states an account number but no account name. */
  readonly accountName: string | null;
  readonly accountNumber: string;
  readonly amount: Money;
  readonly reference: string;
  readonly expiresAt: number | null;
}

export type PaymentOutcome = 'paid' | 'pending' | 'failed' | 'unknown';

// ---------------------------------------------------------------- page rails

export interface PaymentRail {
  readonly id: RailId;
  /** Hosts whose checkout pages this rail understands. */
  readonly hosts: readonly string[];
  matches(url: string): boolean;
  /** Read the transfer instructions the page is showing, or null when it shows none. */
  readTransfer(run: Run, expected: Money): Promise<TransferDetails | null>;
  /** Watch the page for the processor's own verdict. Never guesses. */
  watch(run: Run, expected: Money, options?: { timeoutMs?: number; pollMs?: number }): Promise<PaymentOutcome>;
}

interface RawTransfer {
  bank: string;
  accountName: string;
  accountNumber: string;
  amount: string;
  reference: string;
  expiry: string;
  status: string;
  settledAmount: string;
}

/** Runs inside the page. Reads only marked elements, never arbitrary text. */
export function extractTransfer(): RawTransfer {
  const text = (selectors: string[]): string => {
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && node.textContent && node.textContent.trim()) return node.textContent.trim();
    }
    return '';
  };
  return {
    bank: text(['[data-transfer-bank]', '[data-cy="transfer-bank"]', '.transfer-details .bank']),
    accountName: text(['[data-transfer-account-name]', '[data-cy="transfer-account-name"]', '.transfer-details .account-name']),
    accountNumber: text(['[data-transfer-account-number]', '[data-cy="transfer-account-number"]', '.transfer-details .account-number']),
    amount: text(['[data-transfer-amount]', '[data-cy="transfer-amount"]', '.transfer-details .amount']),
    reference: text(['[data-transfer-reference]', '[data-cy="transfer-reference"]', '.transfer-details .reference']),
    expiry: text(['[data-transfer-expiry]', '[data-cy="transfer-expiry"]', '.transfer-details .expiry']),
    status: text(['[data-payment-status]', '[data-cy="payment-status"]', '#payment-status']),
    settledAmount: text(['[data-settled-amount]', '[data-cy="settled-amount"]']),
  };
}

export abstract class CheckoutPageRail implements PaymentRail {
  abstract readonly id: RailId;
  abstract readonly hosts: readonly string[];

  matches(url: string): boolean {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return this.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    } catch {
      return false;
    }
  }

  async readTransfer(run: Run, expected: Money): Promise<TransferDetails | null> {
    const raw = await run.page.evaluate(extractTransfer);
    if (!raw.bank && !raw.accountNumber) return null;
    if (!raw.accountNumber || !/^\d{6,12}$/.test(raw.accountNumber.replaceAll(' ', ''))) {
      throw new CommerceError('merchant_unsupported', 'the checkout page did not show a transfer account number');
    }
    if (!raw.accountName) {
      throw new CommerceError('merchant_unsupported', 'the checkout page did not show an account name');
    }
    if (!raw.amount) {
      throw new CommerceError('store_unavailable', 'the checkout page did not state the amount to transfer');
    }
    const amount = parseMoney(raw.amount.replace(/[^\d.,]/g, '').replaceAll(',', ''), expected.currency);
    if (amount.units !== expected.units) {
      // The page is the authority; if it disagrees with the quote, the person is told.
      throw new CommerceError('approval_changed', 'the checkout total differs from the quote; ask the person again', {
        quote: expected,
        page: amount,
      });
    }
    let expiresAt: number | null = null;
    const minutes = /(\d{1,3})\s*(?:min|minute)/i.exec(raw.expiry);
    if (minutes) expiresAt = Date.now() + Number(minutes[1]) * 60_000;
    await run.audit('transfer_details_read', { rail: this.id, amount: amount.units });
    return {
      rail: this.id,
      bank: raw.bank,
      accountName: raw.accountName,
      accountNumber: raw.accountNumber.replaceAll(' ', ''),
      amount,
      reference: raw.reference,
      expiresAt,
    };
  }

  async watch(run: Run, expected: Money, options: { timeoutMs?: number; pollMs?: number } = {}): Promise<PaymentOutcome> {
    const timeoutMs = options.timeoutMs ?? 90_000;
    const pollMs = options.pollMs ?? 3_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await run.page.evaluate(extractTransfer);
      const outcome = outcomeOf(raw.status);
      if (outcome === 'paid') {
        const settled = raw.settledAmount || raw.amount;
        if (!settled) return 'unknown';
        const paid = parseMoney(settled.replace(/[^\d.,]/g, '').replaceAll(',', ''), expected.currency);
        if (paid.units !== expected.units) {
          await run.audit('payment_amount_mismatch', { rail: this.id, expected: expected.units, settled: paid.units });
          return 'failed';
        }
        await run.audit('payment_paid', { rail: this.id, amount: paid.units });
        return 'paid';
      }
      if (outcome === 'failed') {
        await run.audit('payment_failed', { rail: this.id, status: raw.status });
        return 'failed';
      }
      await run.page.waitForTimeout(pollMs);
    }
    await run.audit('payment_pending', { rail: this.id });
    return 'pending';
  }
}

export class BankTransferRail extends CheckoutPageRail {
  readonly id = 'bank_transfer' as const;
  readonly hosts = [] as const;
}

// ----------------------------------------------------------- processor rails

/** The processors' own statuses, as each of them spells them. */
const PAID_STATUSES = new Set(['success', 'successful', 'paid', 'confirmed', 'completed']);
const FAILED_STATUSES = new Set(['failed', 'abandoned', 'reversed', 'cancelled', 'canceled', 'declined', 'expired', 'error']);
const PENDING_STATUSES = new Set([
  'pending',
  'pending_bank_transfer',
  'ongoing',
  'processing',
  'new',
  'initiated',
  'charge initiated',
  'send_instructions',
  'send_otp',
  'pay_offline',
  'attention',
  'queued',
]);

function outcomeOf(status: string): PaymentOutcome {
  const value = status.trim().toLowerCase();
  if (PAID_STATUSES.has(value)) return 'paid';
  if (FAILED_STATUSES.has(value)) return 'failed';
  if (PENDING_STATUSES.has(value)) return 'pending';
  return 'unknown';
}

export interface TransferRequest {
  /** Ours, sent to the processor so a verify call can name exactly one charge. */
  readonly reference: string;
  readonly amount: Money;
  readonly customer: { email: string; name?: string; phone?: string };
}

export interface ProcessorRail {
  readonly id: 'paystack' | 'flutterwave';
  /** Ask the processor for a bank-transfer instruction for exactly this amount. */
  createTransfer(request: TransferRequest): Promise<TransferDetails>;
  /** Ask the processor what became of that instruction. Never guesses. */
  watch(reference: string, expected: Money, options?: PollOptions): Promise<PaymentOutcome>;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

export type HttpRequest = (url: string, headers: Record<string, string>, body?: unknown) => Promise<HttpResponse>;

export interface ProcessorOptions {
  readonly env?: Record<string, string | undefined>;
  readonly http?: HttpRequest;
  readonly now?: () => number;
}

const defaultHttp: HttpRequest = async (url, headers, body) => {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text: text.slice(0, 600) };
};

function readKey(options: ProcessorOptions, name: string, testPrefix: string, livePrefix: string): string {
  const value = (options.env ?? process.env)[name];
  if (!value) {
    throw new CommerceError('rail_unavailable', `${name} is not set; this rail cannot ask the processor for a transfer`, { variable: name });
  }
  if (value.startsWith(livePrefix)) {
    throw new CommerceError('rail_unavailable', `${name} is a live key; this rail runs in test mode only`, { variable: name });
  }
  if (!value.startsWith(testPrefix)) {
    throw new CommerceError('rail_unavailable', `${name} is not a recognised ${testPrefix}… test key`, { variable: name });
  }
  return value;
}

function assertNaira(amount: Money, processor: string): void {
  if (amount.currency !== 'NGN') {
    throw new CommerceError('merchant_unsupported', `${processor} transfers settle in NGN only`, { currency: amount.currency });
  }
}

function digitsOnly(value: string): string {
  return value.replace(/[^\d]/g, '');
}

/** The processor must ask for exactly the quoted amount, in its own minor units. */
function sameAmountUnits(units: unknown, expected: Money, processor: string): Money {
  if (typeof units !== 'number' || !Number.isSafeInteger(units)) {
    throw new CommerceError('rail_unavailable', `${processor} stated no usable amount for this instruction`, { processor });
  }
  if (units !== expected.units) {
    throw new CommerceError('approval_changed', `${processor} asked for a different amount than the quote; ask the person again`, {
      quote: expected,
      processor: { currency: expected.currency, units },
    });
  }
  return moneyFromUnits(units, expected.currency);
}

/** The same check for a processor that states its amount as decimal text. */
function sameAmountText(text: unknown, expected: Money, processor: string): Money {
  if (typeof text !== 'string' && typeof text !== 'number') {
    throw new CommerceError('rail_unavailable', `${processor} stated no usable amount for this instruction`, { processor });
  }
  let amount: Money;
  try {
    amount = parseMoney(String(text), expected.currency);
  } catch {
    throw new CommerceError('rail_unavailable', `${processor} stated an amount that could not be read`, { processor, stated: String(text).slice(0, 40) });
  }
  if (amount.units !== expected.units) {
    throw new CommerceError('approval_changed', `${processor} asked for a different amount than the quote; ask the person again`, {
      quote: expected,
      processor: amount,
    });
  }
  return amount;
}

export interface PollOptions {
  /** Milliseconds to keep asking before giving up; 0 asks once. Defaults to 0. */
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/**
 * Asks again until the processor settles the instruction or the window closes.
 * One that is still pending at the deadline stays pending: it is never assumed paid.
 */
async function pollUntilSettled(verify: () => Promise<PaymentOutcome>, options: PollOptions = {}): Promise<PaymentOutcome> {
  const timeoutMs = options.timeoutMs ?? 0;
  const pollMs = options.pollMs ?? 3_000;
  const deadline = Date.now() + timeoutMs;
  let outcome = await verify();
  while (outcome === 'pending' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    outcome = await verify();
  }
  return outcome;
}

/** `2026-12-04T13:33:56.000Z`, or null for text that names no instant. */
function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Flutterwave states expiry in Lagos wall-clock time: `2026-12-04 2:04:12 PM`. */
export function parseLagosTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i.exec(value.trim());
  if (!match) return parseInstant(value);
  const [, year, month, day, hourText, minute, second = '0', meridiem] = match;
  let hour = Number(hourText);
  if (meridiem) {
    const pm = meridiem.toUpperCase() === 'PM';
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  // West Africa Time is UTC+1 all year: no daylight saving to apply.
  return Date.UTC(Number(year), Number(month) - 1, Number(day), hour - 1, Number(minute), Number(second));
}

export class PaystackRail implements ProcessorRail {
  readonly id = 'paystack' as const;
  static readonly EXPIRY_MINUTES = 30;

  readonly #options: ProcessorOptions;

  constructor(options: ProcessorOptions = {}) {
    this.#options = options;
  }

  #http(): HttpRequest {
    return this.#options.http ?? defaultHttp;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async createTransfer(request: TransferRequest): Promise<TransferDetails> {
    assertNaira(request.amount, 'paystack');
    const key = readKey(this.#options, 'PAYSTACK_SECRET_KEY', 'sk_test_', 'sk_live_');
    const expiresAt = new Date(this.#now() + PaystackRail.EXPIRY_MINUTES * 60_000).toISOString();
    const response = await this.#http()('https://api.paystack.co/charge', { authorization: `Bearer ${key}` }, {
      email: request.customer.email,
      amount: request.amount.units,
      currency: request.amount.currency,
      reference: request.reference,
      // Paystack requires the expiry inside the bank_transfer object, not beside it.
      bank_transfer: { email: request.customer.email, account_expires_at: expiresAt },
    });
    const data = response.body?.data;
    if (response.status !== 200 || response.body?.status !== true || !data) {
      throw new CommerceError('rail_unavailable', `paystack refused the charge: ${String(response.body?.message ?? response.text).slice(0, 200)}`, {
        processor: 'paystack',
        status: response.status,
      });
    }
    const accountNumber = digitsOnly(String(data.account_number ?? ''));
    if (!/^\d{6,12}$/.test(accountNumber)) {
      throw new CommerceError('rail_unavailable', 'paystack returned no usable account number', { processor: 'paystack' });
    }
    const amount = sameAmountUnits(data.amount, request.amount, 'paystack');
    return {
      rail: 'paystack',
      bank: typeof data.bank === 'object' && data.bank !== null ? String(data.bank.name ?? '').trim() : String(data.bank ?? '').trim(),
      accountName: typeof data.account_name === 'string' && data.account_name.trim() ? data.account_name.trim() : null,
      accountNumber,
      amount,
      reference: String(data.reference ?? request.reference),
      expiresAt: parseInstant(data.account_expires_at) ?? Date.parse(expiresAt),
    };
  }

  async watch(reference: string, expected: Money, options: PollOptions = {}): Promise<PaymentOutcome> {
    return pollUntilSettled(() => this.#check(reference, expected), options);
  }

  async #check(reference: string, expected: Money): Promise<PaymentOutcome> {
    const key = readKey(this.#options, 'PAYSTACK_SECRET_KEY', 'sk_test_', 'sk_live_');
    const response = await this.#http()(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      authorization: `Bearer ${key}`,
    });
    if (response.status !== 200 || !response.body?.data) return 'unknown';
    const data = response.body.data;
    const outcome = outcomeOf(String(data.status ?? ''));
    if (outcome !== 'paid') return outcome;
    // Paystack states a verified amount in kobo, the same minor unit as Money.
    return Number(data.amount) === expected.units ? 'paid' : 'failed';
  }
}

export class FlutterwaveRail implements ProcessorRail {
  readonly id = 'flutterwave' as const;

  readonly #options: ProcessorOptions;

  constructor(options: ProcessorOptions = {}) {
    this.#options = options;
  }

  #http(): HttpRequest {
    return this.#options.http ?? defaultHttp;
  }

  async createTransfer(request: TransferRequest): Promise<TransferDetails> {
    assertNaira(request.amount, 'flutterwave');
    const key = readKey(this.#options, 'FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST', 'FLWSECK-');
    const response = await this.#http()('https://api.flutterwave.com/v3/charges?type=bank_transfer', { authorization: `Bearer ${key}` }, {
      tx_ref: request.reference,
      amount: formatMoney(request.amount),
      currency: request.amount.currency,
      email: request.customer.email,
      ...(request.customer.phone ? { phone_number: request.customer.phone } : {}),
      fullname: request.customer.name ?? request.customer.email,
    });
    const authorization = response.body?.meta?.authorization ?? response.body?.data?.meta?.authorization;
    if (response.status !== 200 || response.body?.status !== 'success' || !authorization) {
      throw new CommerceError('rail_unavailable', `flutterwave refused the charge: ${String(response.body?.message ?? response.text).slice(0, 200)}`, {
        processor: 'flutterwave',
        status: response.status,
      });
    }
    const accountNumber = digitsOnly(String(authorization.transfer_account ?? ''));
    if (!/^\d{6,12}$/.test(accountNumber)) {
      throw new CommerceError('rail_unavailable', 'flutterwave returned no usable account number', { processor: 'flutterwave' });
    }
    // transfer_account is the account number; the beneficiary name is the note.
    const note = typeof authorization.transfer_note === 'string' && authorization.transfer_note.trim() ? authorization.transfer_note.trim() : null;
    const amount = sameAmountText(authorization.transfer_amount, request.amount, 'flutterwave');
    return {
      rail: 'flutterwave',
      bank: String(authorization.transfer_bank ?? '').trim(),
      accountName: note,
      accountNumber,
      amount,
      reference: String(authorization.transfer_reference ?? request.reference),
      expiresAt: parseLagosTime(authorization.account_expiration),
    };
  }

  async watch(reference: string, expected: Money, options: PollOptions = {}): Promise<PaymentOutcome> {
    return pollUntilSettled(() => this.#check(reference, expected), options);
  }

  async #check(reference: string, expected: Money): Promise<PaymentOutcome> {
    const key = readKey(this.#options, 'FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST', 'FLWSECK-');
    const response = await this.#http()(
      `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      { authorization: `Bearer ${key}` },
    );
    if (response.status === 400 && /no transaction was found/i.test(String(response.body?.message ?? response.text))) {
      // Nobody has paid yet: the processor has no transaction for this reference.
      return 'pending';
    }
    if (response.status !== 200 || !response.body?.data) return 'unknown';
    const data = response.body.data;
    const outcome = outcomeOf(String(data.status ?? ''));
    if (outcome !== 'paid') return outcome;
    // Flutterwave states a verified amount in naira, so it is parsed, never rounded.
    try {
      return parseMoney(String(data.amount ?? ''), expected.currency).units === expected.units ? 'paid' : 'failed';
    } catch {
      // A paid transaction whose amount cannot be read is not a payment we can confirm.
      return 'unknown';
    }
  }
}

/** The processor a rail id names, or null for the rails that are not processors. */
export function processorRail(id: string, options: ProcessorOptions = {}): ProcessorRail | null {
  if (id === 'paystack') return new PaystackRail(options);
  if (id === 'flutterwave') return new FlutterwaveRail(options);
  return null;
}

// -------------------------------------------------------------- payout rails

/**
 * Paying a merchant's account, which is the other direction from a charge.
 *
 * A Nigerian checkout that takes a bank transfer states an account number, a
 * bank and an amount; paying it means a transfer out of the platform's balance
 * to that account. The stance is the same as the collecting rails: test keys
 * only, the amount the order was approved for, and a reference that makes a
 * retry the same payout instead of a second one.
 */
export interface PayoutRequest {
  /** The processor's own bank code, as the processor lists banks. */
  readonly bank: string;
  readonly accountNumber: string;
  readonly accountName?: string;
  readonly amount: Money;
  /** One payout per instruction: a retry keeps this, a new instruction gets a new one. */
  readonly reference: string;
  readonly reason?: string;
}

export type PayoutOutcome = PaymentOutcome;

export interface PayoutResult {
  readonly rail: 'paystack' | 'flutterwave';
  readonly reference: string;
  /** The processor's own id for the transfer, when it stated one. */
  readonly id: string | null;
  readonly status: PayoutOutcome;
  /** True when the processor holds the transfer until somebody gives a code. */
  readonly needsOtp: boolean;
  readonly message?: string;
}

export interface PayoutRail {
  readonly id: 'paystack' | 'flutterwave';
  pay(request: PayoutRequest): Promise<PayoutResult>;
  /** What became of a payout, asked by the id the processor gave it. */
  status(id: string): Promise<PayoutOutcome>;
  /**
   * What became of a payout, asked by the reference it was sent with: a claim
   * whose pay call never returned a processor id is reconciled this way instead
   * of being assumed unsent.
   */
  statusByReference?(reference: string): Promise<PayoutOutcome>;
}

function tenDigitsOrRefuse(accountNumber: string, processor: string): string {
  const digits = digitsOnly(accountNumber);
  if (!/^\d{10}$/.test(digits)) {
    throw new CommerceError('invalid_input', `a Nigerian account number is ten digits; ${processor} was given ${digits.length}`);
  }
  return digits;
}

function bankCodeOrRefuse(bank: string, processor: string): string {
  const code = bank.trim();
  if (!/^\d{3,6}$/.test(code)) {
    throw new CommerceError('merchant_unsupported', `${processor} pays to a bank code, and the checkout named no code`, { bank });
  }
  return code;
}

export class PaystackPayout implements PayoutRail {
  readonly id = 'paystack' as const;
  readonly #options: ProcessorOptions;

  constructor(options: ProcessorOptions = {}) {
    this.#options = options;
  }

  #http(): HttpRequest {
    return this.#options.http ?? defaultHttp;
  }

  #key(): string {
    return readKey(this.#options, 'PAYSTACK_SECRET_KEY', 'sk_test_', 'sk_live_');
  }

  async pay(request: PayoutRequest): Promise<PayoutResult> {
    assertNaira(request.amount, 'paystack');
    const accountNumber = tenDigitsOrRefuse(request.accountNumber, 'paystack');
    const bank = bankCodeOrRefuse(request.bank, 'paystack');
    const key = this.#key();
    // A recipient is the processor's own record of who gets paid; transfers name it.
    const recipient = await this.#http()('https://api.paystack.co/transferrecipient', { authorization: `Bearer ${key}` }, {
      type: 'nuban',
      name: request.accountName ?? `Merchant ${accountNumber.slice(-4)}`,
      account_number: accountNumber,
      bank_code: bank,
      currency: request.amount.currency,
    });
    const recipientCode = recipient.body?.data?.recipient_code;
    if (recipient.status !== 200 || recipient.body?.status !== true || typeof recipientCode !== 'string') {
      throw new CommerceError(
        'rail_unavailable',
        `paystack refused the recipient: ${String(recipient.body?.message ?? recipient.text).slice(0, 200)}`,
        { processor: 'paystack', status: recipient.status },
      );
    }
    const transfer = await this.#http()('https://api.paystack.co/transfer', { authorization: `Bearer ${key}` }, {
      source: 'balance',
      amount: request.amount.units,
      recipient: recipientCode,
      reason: request.reason ?? 'Merchant order',
      reference: request.reference,
      currency: request.amount.currency,
    });
    const data = transfer.body?.data ?? {};
    const status = String(data.status ?? '');
    if (transfer.status !== 200 && transfer.status !== 201) {
      throw new CommerceError(
        'rail_unavailable',
        `paystack refused the transfer: ${String(transfer.body?.message ?? transfer.text).slice(0, 200)}`,
        { processor: 'paystack', status: transfer.status },
      );
    }
    // Paystack answers 200 while it holds the transfer for a one-time code, and
    // that is a pending payout rather than a paid one.
    const held = status === 'otp' || status === 'send_otp';
    return {
      rail: 'paystack',
      reference: String(data.reference ?? request.reference),
      id: data.id === undefined || data.id === null ? null : String(data.id),
      status: held ? 'pending' : outcomeOf(status),
      needsOtp: held,
      ...(transfer.body?.status === false ? { message: String(transfer.body.message ?? '').slice(0, 200) } : {}),
    };
  }

  async status(id: string): Promise<PayoutOutcome> {
    const response = await this.#http()(`https://api.paystack.co/transfer/${encodeURIComponent(id)}`, { authorization: `Bearer ${this.#key()}` });
    if (response.status !== 200 || !response.body?.data) return 'unknown';
    return outcomeOf(String(response.body.data.status ?? ''));
  }

  async statusByReference(reference: string): Promise<PayoutOutcome> {
    const response = await this.#http()(`https://api.paystack.co/transfer/verify/${encodeURIComponent(reference)}`, { authorization: `Bearer ${this.#key()}` });
    if (response.status !== 200 || response.body?.status !== true || !response.body?.data) return 'unknown';
    return outcomeOf(String(response.body.data.status ?? ''));
  }
}

export class FlutterwavePayout implements PayoutRail {
  readonly id = 'flutterwave' as const;
  readonly #options: ProcessorOptions;

  constructor(options: ProcessorOptions = {}) {
    this.#options = options;
  }

  #http(): HttpRequest {
    return this.#options.http ?? defaultHttp;
  }

  #key(): string {
    return readKey(this.#options, 'FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST', 'FLWSECK-');
  }

  async pay(request: PayoutRequest): Promise<PayoutResult> {
    assertNaira(request.amount, 'flutterwave');
    const accountNumber = tenDigitsOrRefuse(request.accountNumber, 'flutterwave');
    const bank = bankCodeOrRefuse(request.bank, 'flutterwave');
    const response = await this.#http()('https://api.flutterwave.com/v3/transfers', { authorization: `Bearer ${this.#key()}` }, {
      account_bank: bank,
      account_number: accountNumber,
      amount: formatMoney(request.amount),
      narration: request.reason ?? 'Merchant order',
      currency: request.amount.currency,
      reference: request.reference,
    });
    const data = response.body?.data ?? {};
    const status = String(data.status ?? '');
    if (response.status !== 200 && response.status !== 201) {
      throw new CommerceError(
        'rail_unavailable',
        `flutterwave refused the transfer: ${String(response.body?.message ?? response.text).slice(0, 200)}`,
        { processor: 'flutterwave', status: response.status },
      );
    }
    return {
      rail: 'flutterwave',
      reference: String(data.reference ?? request.reference),
      id: data.id === undefined || data.id === null ? null : String(data.id),
      status: outcomeOf(status),
      needsOtp: false,
      ...(response.body?.status !== 'success' ? { message: String(response.body?.message ?? '').slice(0, 200) } : {}),
    };
  }

  async status(id: string): Promise<PayoutOutcome> {
    const response = await this.#http()(`https://api.flutterwave.com/v3/transfers/${encodeURIComponent(id)}`, { authorization: `Bearer ${this.#key()}` });
    if (response.status !== 200 || !response.body?.data) return 'unknown';
    return outcomeOf(String(response.body.data.status ?? ''));
  }

  async statusByReference(reference: string): Promise<PayoutOutcome> {
    const response = await this.#http()(`https://api.flutterwave.com/v3/transfers?reference=${encodeURIComponent(reference)}`, { authorization: `Bearer ${this.#key()}` });
    const rows = response.body?.data;
    if (response.status !== 200 || !Array.isArray(rows)) return 'unknown';
    const found = (rows as Array<Record<string, unknown>>).find((entry) => String(entry?.reference ?? '') === reference);
    if (found === undefined) return 'unknown';
    return outcomeOf(String(found.status ?? ''));
  }
}

/**
 * The payout rail an operator configured, or none. Payouts are a separate
 * choice from collecting: a deployment may collect with one processor and pay
 * merchants with the other.
 */
export function payoutFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: ProcessorOptions = {},
): PayoutRail | null {
  const wanted = String(env.COMMERCE_PAYOUT_RAIL ?? '').trim().toLowerCase();
  const merged: ProcessorOptions = { ...options, env };
  if (wanted === 'paystack') return new PaystackPayout(merged);
  if (wanted === 'flutterwave') return new FlutterwavePayout(merged);
  if (wanted !== '') return null;
  if (env.FLUTTERWAVE_SECRET_KEY) return new FlutterwavePayout(merged);
  if (env.PAYSTACK_SECRET_KEY) return new PaystackPayout(merged);
  return null;
}
