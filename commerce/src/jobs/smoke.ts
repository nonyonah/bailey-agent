/**
 * The must-pass checkout smoke: flows 1–5, each driven to the point just
 * before any money would move, so a regression shows up before a person hits it.
 *
 *   1. Crossmint card order on a global store: quote, then start the order
 *      with no passkey approval and no card consent. The vault must stop at the
 *      approval step and release no card; nothing is charged or filled.
 *   2. Viva card: quote, create the booking and open the Nomba page with no
 *      passkey approval and no card consent. The card step must refuse before
 *      the vault prepares or fills anything; nothing is charged.
 *   3. Genesis handoff: quote, then the cinema's own booking page for that
 *      film and showtime, with no passkey and no vault call.
 *   4. Konga handoff: quote, then fill the cart in the signed-in Konga session
 *      and hand the cart link back. A signed-out session is reported as needing
 *      a sign-in, never typed by the smoke.
 *   5. Viva bank transfer: quote, create the booking and read the bank account
 *      the Nomba page states, plus the page the worker watches until paid.
 *
 * Nothing here ever mints a card consent, submits a card charge or pays a
 * merchant. The account flows only run for the dedicated test account named by
 * COMMERCE_SMOKE_USER_REF; nothing defaults to a real person's saved card.
 */
import { randomBytes } from 'node:crypto';
import type { BrowserProvider } from '../browser/session.ts';
import { CommerceError } from '../core/errors.ts';
import { hashTerms } from '../core/ids.ts';
import type { Address, MerchantAdapter, MerchantContext, QuoteTerms } from '../core/merchant.ts';
import type { AdapterRegistry } from '../core/merchant.ts';
import { formatMoney, type Money } from '../core/money.ts';
import type { Approval } from '../core/order.ts';
import type { StoredOrder, Store } from '../core/store.ts';
import { crossmintItemId } from '../merchants/crossmint/adapter.ts';
import { readGenesisQuote, readGenesisWeek, type GenesisTicket } from '../merchants/cinema/genesis.ts';
import { lagosLabel, readVivaShowtime, readVivaWeek, weekDates, type VivaShowing, type VivaShowtime } from '../merchants/cinema/viva.ts';
import { paymentWatchUrl } from '../payments/pagewatch.ts';
import type { CardVault, CardVaultPurchase } from '../payments/vault.ts';

export type SmokeFlowId = 'crossmint_card' | 'viva_card' | 'genesis_handoff' | 'konga_handoff' | 'viva_transfer';
export type SmokeFlowStatus = 'ok' | 'failed' | 'skipped';

export interface SmokeFlowResult {
  readonly flow: SmokeFlowId;
  readonly title: string;
  readonly status: SmokeFlowStatus;
  readonly detail: string;
  readonly ms: number;
}

export interface CheckoutsSmokeReport {
  /** When the run started. */
  readonly at: number;
  /** True when no flow failed; a skipped flow did not run here and is not a failure. */
  readonly ok: boolean;
  readonly flows: readonly SmokeFlowResult[];
  /** Why the smoke could not run at all, when it could not. */
  readonly error?: string;
}

export interface SmokeConfig {
  /** The user_ref whose saved Crossmint card and Konga session the smoke uses. */
  readonly userRef?: string;
  readonly city?: string;
  /** The global store product the Crossmint flow quotes. */
  readonly crossmintUrl?: string;
  /** Where the Crossmint store ships; a US address prices the quote in dollars. */
  readonly crossmintAddress?: Address;
  /** The Nigerian address the cinema and Konga quotes use. */
  readonly address?: Address;
  readonly guest?: {
    readonly name: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly email: string;
    readonly phone: string;
  };
  /** Viva branches tried in order; the first with a bookable single ticket is used. */
  readonly vivaBranchIds?: readonly string[];
  readonly genesisBranchId?: string;
  readonly kongaItemId?: string;
}

export interface CheckoutsSmokeDeps {
  readonly registry: AdapterRegistry;
  readonly store: Store;
  readonly userSalt: string;
  /** The deployment's card vault: the one the cinema card flow would fill. */
  readonly vault: CardVault;
  readonly provider?: BrowserProvider;
  readonly config?: SmokeConfig;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  /** Injectable schedule readers, so the smoke can be tested without the cinemas. */
  readonly vivaWeek?: (branchId: string, now: Date) => Promise<VivaShowing[]>;
  readonly vivaShowtime?: (showtimeId: string) => Promise<VivaShowtime | null>;
  readonly genesisWeek?: (branchId: string, now: Date) => Promise<VivaShowing[]>;
  readonly genesisQuote?: (
    branchId: string,
    date: string,
    film: string,
    time: string,
  ) => Promise<{ tickets: readonly GenesisTicket[]; perfcode: string; bookUrl: string } | null>;
}

export const SMOKE_DEFAULTS = {
  crossmintUrl: 'https://www.naturallife.com/products/latte-mug-woodland-critters',
  vivaBranchIds: ['cinema:viva:ikeja', 'cinema:viva:lekki', 'cinema:viva:ota', 'cinema:viva:ilorin', 'cinema:viva:ibadan', 'cinema:viva:enugu'],
  genesisBranchId: 'cinema:genesis:lekki-purple',
  kongaItemId: 'konga:itel-micro-usb-cable-1-m-icd-m20-5899176',
  city: 'Lagos',
} as const;

export const SMOKE_GUEST = {
  name: 'Bailey Smoke',
  firstName: 'Bailey',
  lastName: 'Smoke',
  email: 'smoke@bailey.example',
  phone: '+2348012345678',
} as const;

/** A Nigerian delivery address for the cinema and Konga quotes. */
export const SMOKE_ADDRESS: Address = {
  name: 'Bailey Smoke',
  phone: '+2348012345678',
  street: '1 Marina Road',
  city: 'Lagos',
  state: 'Lagos',
  country: 'NG',
};

/** A US delivery address, so a global store prices the Crossmint quote in dollars. */
export const SMOKE_CROSSMINT_ADDRESS: Address = {
  name: 'Bailey Smoke',
  phone: '+14155550100',
  street: '1 Market Street',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
  country: 'US',
  email: 'smoke@bailey.example',
};

/** The smoke's settings from the operator's environment, with the built-in defaults. */
export function smokeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmokeConfig {
  const pick = (value: string | undefined): string => (value ?? '').trim();
  const name = pick(env.COMMERCE_SMOKE_GUEST_NAME) || SMOKE_GUEST.name;
  const [first, ...rest] = name.split(/\s+/);
  const guest = {
    name,
    firstName: first || SMOKE_GUEST.firstName,
    lastName: rest.join(' ') || SMOKE_GUEST.lastName,
    email: pick(env.COMMERCE_SMOKE_GUEST_EMAIL) || SMOKE_GUEST.email,
    phone: pick(env.COMMERCE_SMOKE_GUEST_PHONE) || SMOKE_GUEST.phone,
  };
  return {
    ...(pick(env.COMMERCE_SMOKE_USER_REF) === '' ? {} : { userRef: pick(env.COMMERCE_SMOKE_USER_REF) }),
    ...(pick(env.COMMERCE_SMOKE_CITY) === '' ? {} : { city: pick(env.COMMERCE_SMOKE_CITY) }),
    ...(pick(env.COMMERCE_SMOKE_CROSSMINT_URL) === '' ? {} : { crossmintUrl: pick(env.COMMERCE_SMOKE_CROSSMINT_URL) }),
    ...(pick(env.COMMERCE_SMOKE_VIVA_BRANCH) === ''
      ? {}
      : { vivaBranchIds: pick(env.COMMERCE_SMOKE_VIVA_BRANCH).split(',').map((branch) => branch.trim()).filter((branch) => branch !== '') }),
    ...(pick(env.COMMERCE_SMOKE_GENESIS_BRANCH) === '' ? {} : { genesisBranchId: pick(env.COMMERCE_SMOKE_GENESIS_BRANCH) }),
    ...(pick(env.COMMERCE_SMOKE_KONGA_ITEM) === '' ? {} : { kongaItemId: pick(env.COMMERCE_SMOKE_KONGA_ITEM) }),
    guest,
    address: { ...SMOKE_ADDRESS, name: guest.name, phone: guest.phone, email: guest.email },
  };
}

const SMOKE_USER_ID = 'smoke:checkouts';
/** A showtime already under way is not bookable; leave the cinema time to open the sale. */
const SHOWING_LEAD_MS = 15 * 60_000;
const GENESIS_HOSTS = new Set(['genesiscinemas.com', 'www.genesiscinemas.com', 'eu.internet-ticketing.com']);

interface FlowOutcome {
  readonly status: SmokeFlowStatus;
  readonly detail: string;
}

interface SmokeIdentity {
  readonly userRefHash: string;
  readonly source: string;
}

interface ShowingSlot {
  readonly date: string;
  readonly time: string;
}

interface SmokeContext {
  readonly deps: CheckoutsSmokeDeps;
  readonly config: SmokeConfig;
  readonly now: number;
  readonly identity: SmokeIdentity | null;
  viva?: Promise<VivaSearch>;
}

interface VivaPick {
  readonly branchId: string;
  readonly showing: VivaShowing;
  readonly slot: ShowingSlot;
  readonly ticketName: string;
}

interface VivaSearch {
  readonly picks: readonly VivaPick[];
  readonly error: string | null;
}

/** Stops the run the moment the vault would fill the card, before the pay button can exist. */
class SmokeStop extends Error {
  constructor() {
    super('the checkout smoke stops before any card is filled or submitted');
    this.name = 'SmokeStop';
  }
}

/** What the card flow asked of the vault: a fill is never allowed, and stops the run. */
class SmokeCardVault implements CardVault {
  readonly #inner: CardVault;
  prepares = 0;
  placeholders = 0;
  prepared: { transactionId: string; nextAction: string; approvalUrl?: string; reason?: string; rail?: string } | null = null;

  constructor(inner: CardVault) {
    this.#inner = inner;
  }

  get id(): CardVault['id'] {
    return this.#inner.id;
  }

  get enabled(): boolean {
    return this.#inner.enabled;
  }

  merchantCheck(domain: string) {
    return this.#inner.merchantCheck(domain);
  }

  async prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string) {
    this.prepares += 1;
    const prepared = await this.#inner.prepare(purchase, maxSpend, idempotencyKey);
    this.prepared = prepared;
    return prepared;
  }

  async placeholder(): Promise<never> {
    this.placeholders += 1;
    throw new SmokeStop();
  }

  status(transactionId: string) {
    return this.#inner.status(transactionId);
  }
}

/** A vault that records and refuses any use: the Genesis handoff must never ask it for a card. */
class ForbiddenVault implements CardVault {
  readonly id = 'crossmint' as const;
  readonly enabled = true;
  readonly called: string[] = [];

  #refuse(method: string): never {
    this.called.push(method);
    throw new Error(`the Genesis handoff must not call the card vault (${method})`);
  }

  async merchantCheck(): Promise<never> {
    this.#refuse('merchantCheck');
  }

  async prepare(): Promise<never> {
    this.#refuse('prepare');
  }

  async placeholder(): Promise<never> {
    this.#refuse('placeholder');
  }

  async status(): Promise<never> {
    this.#refuse('status');
  }
}

const FLOWS: ReadonlyArray<readonly [SmokeFlowId, string, (ctx: SmokeContext) => Promise<FlowOutcome>]> = [
  ['crossmint_card', 'Crossmint card order on a global store', crossmintCardFlow],
  ['viva_card', 'Viva card on the cinema payment page', vivaCardFlow],
  ['genesis_handoff', 'Genesis handoff page', genesisHandoffFlow],
  ['konga_handoff', 'Konga cart handoff', kongaHandoffFlow],
  ['viva_transfer', 'Viva bank transfer', vivaTransferFlow],
];

export async function runCheckoutsSmoke(deps: CheckoutsSmokeDeps): Promise<CheckoutsSmokeReport> {
  const now = deps.now?.() ?? Date.now();
  const config = deps.config ?? {};
  const identity = resolveIdentity(deps, config);
  const ctx: SmokeContext = { deps, config, now, identity };
  const flows: SmokeFlowResult[] = [];
  for (const [flow, title, run] of FLOWS) {
    const started = Date.now();
    let outcome: FlowOutcome;
    try {
      outcome = await run(ctx);
    } catch (error) {
      outcome = { status: 'failed', detail: describeError(error) };
    }
    flows.push({ flow, title, status: outcome.status, detail: limit(outcome.detail, 700), ms: Math.max(0, Date.now() - started) });
  }
  return { at: now, ok: flows.every((flow) => flow.status !== 'failed'), flows };
}

/** One line per run for an operator log, with the reason each unfinished flow gave. */
export function formatSmokeReport(report: CheckoutsSmokeReport): string {
  const counts = { ok: 0, skipped: 0, failed: 0 };
  for (const flow of report.flows) counts[flow.status] += 1;
  const head = `smoke ${new Date(report.at).toISOString()} passed=${counts.ok} skipped=${counts.skipped} failed=${counts.failed}`;
  const lines = report.flows
    .filter((flow) => flow.status !== 'ok')
    .map((flow) => `  ${flow.flow} ${flow.status}: ${flow.detail}`);
  if (report.error !== undefined) lines.unshift(`  error: ${report.error}`);
  return lines.length === 0 ? head : `${head}\n${lines.join('\n')}`;
}

/** Whether the operator opted the worker into the daily smoke (COMMERCE_SMOKE=on). */
export function smokeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|1|true|yes)$/i.test((env.COMMERCE_SMOKE ?? '').trim());
}

/**
 * The dedicated test account named by COMMERCE_SMOKE_USER_REF. Nothing is
 * guessed: without it the flows that need an account are skipped, never run
 * against whoever saved a card most recently.
 */
function resolveIdentity(deps: CheckoutsSmokeDeps, config: SmokeConfig): SmokeIdentity | null {
  const ref = (config.userRef ?? '').trim();
  if (ref === '') return null;
  return { userRefHash: deps.store.userRefHash(ref, deps.userSalt), source: 'COMMERCE_SMOKE_USER_REF' };
}

/**
 * The store's checkout, read until it states a price: a preparing checkout is
 * read again on the same run, and a question the store asks is answered from
 * its own options (a choice field's first option is the one the page already
 * selected). A question with no options is never invented: the flow reports it.
 */
async function quoteCrossmint(
  adapter: MerchantAdapter,
  config: SmokeConfig,
  context: MerchantContext,
): Promise<{ terms: QuoteTerms | null; answered: readonly string[]; reason?: string }> {
  const itemId = crossmintItemId(config.crossmintUrl ?? SMOKE_DEFAULTS.crossmintUrl);
  const delivery = { type: 'address' as const, address: config.crossmintAddress ?? SMOKE_CROSSMINT_ADDRESS };
  const guest = config.guest ?? SMOKE_GUEST;
  const answers: Record<string, string> = {};
  const answered: string[] = [];
  let runId: string | undefined;
  let reason: string | undefined;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const terms = await adapter.quote(
        {
          itemId,
          quantity: 1,
          delivery,
          guest,
          mode: 'handoff',
          ...(Object.keys(answers).length === 0 ? {} : { answers }),
          ...(runId === undefined ? {} : { runId }),
        },
        context,
      );
      return { terms, answered };
    } catch (error) {
      if (!(error instanceof CommerceError)) throw error;
      if (error.details.pending === true && typeof error.details.run_id === 'string') {
        runId = error.details.run_id;
        reason = error.message;
        await sleep(1_000);
        continue;
      }
      const fields = Array.isArray(error.details.fields)
        ? (error.details.fields as Array<Record<string, unknown>>)
        : [];
      const missing = fields.filter((field) => typeof field.key === 'string' && !(field.key in answers));
      const optionsOf = (field: Record<string, unknown>): string[] =>
        (Array.isArray(field.options) ? field.options : [])
          .map((option) => (typeof option === 'object' && option !== null ? (option as { value?: unknown }).value : undefined))
          .filter((value): value is string => typeof value === 'string' && value !== '');
      const choice = missing.filter((field) => optionsOf(field).length > 0);
      if (choice.length === 0) return { terms: null, answered, reason: describeError(error) };
      for (const field of choice) {
        const key = field.key as string;
        answers[key] = optionsOf(field)[0]!;
        if (!answered.includes(key)) answered.push(key);
      }
      if (typeof error.details.run_id === 'string') runId = error.details.run_id;
      reason = error.message;
    }
  }
  return { terms: null, answered, reason: reason === undefined ? 'the store checkout never reached a price' : `the store checkout did not reach a price: ${reason}` };
}

/**
 * Flow 1: a Crossmint card order on a global store with no passkey approval
 * and no card consent. The vault must stop at the approval step and release
 * no card; nothing is charged or filled.
 */
async function crossmintCardFlow(ctx: SmokeContext): Promise<FlowOutcome> {
  const { deps, config, now, identity } = ctx;
  if (!deps.registry.has('crossmint')) return skip('the crossmint adapter is not configured on this deployment');
  const adapter = deps.registry.get('crossmint');
  const vault = (adapter as { vault?: CardVault }).vault;
  if (vault === undefined || vault.enabled !== true) {
    return skip('the Crossmint card vault is not configured (CROSSMINT_CLIENT_API_KEY, CROSSMINT_PROJECT_ID and CROSSMINT_JWT_PRIVATE_KEY)');
  }
  if (identity === null) return skip('no smoke test account: set COMMERCE_SMOKE_USER_REF to the dedicated test account');
  const card = await deps.store.crossmintCard(identity.userRefHash);
  if (card === null) return skip(`no Crossmint card is saved for the smoke test account (${identity.source})`);
  const context: MerchantContext = { userId: identity.userRefHash, city: config.city ?? SMOKE_DEFAULTS.city, device: 'desktop' };
  const quote = await quoteCrossmint(adapter, config, context);
  if (quote.terms === null) return failed(quote.reason ?? 'the store checkout did not reach a price');
  const terms = quote.terms;
  if (!Number.isSafeInteger(terms.total.units) || terms.total.units <= 0) {
    return failed(`the quote stated no total (${formatMoney(terms.total)} ${terms.total.currency})`);
  }
  const answered = quote.answered.length === 0 ? '' : ` (answered the store's questions: ${quote.answered.join(', ')})`;
  const orderId = `smoke_${now}_${randomBytes(4).toString('hex')}`;
  const termsHash = hashTerms(terms);
  // No passkey approval was given for this order, so no card consent is
  // minted: the vault must keep the card at the approval step.
  try {
    const placed = await adapter.startOrder(
      {
        terms,
        approvalUrl: 'https://bailey.example/smoke/approve',
        maxSpend: terms.total,
        userRefHash: identity.userRefHash,
        orderId,
        termsHash,
        approvedTotal: terms.total,
        abort: () => true,
      },
      context,
    );
    return failed(`the checkout returned ${placed.merchantOrderId} without a passkey approval; check that no charge was submitted`);
  } catch (error) {
    if (error instanceof CommerceError && error.code === 'approval_required') {
      const next = typeof error.details.next_action === 'string' ? error.details.next_action : '';
      if (next === 'save_card') return failed(`no card is saved in the Crossmint vault for the smoke test account: ${error.message}`);
      if (next === 'verification_required' || next === 'card_allowance_pending') {
        return ok(
          `quoted ${formatMoney(terms.total)} ${terms.total.currency}${answered}; with no passkey approval and no card consent the vault stopped at the approval step (${next}) and nothing was charged or filled`,
        );
      }
      return failed(`the vault stopped at an unexpected step (${next || 'approval_required'}): ${error.message}`);
    }
    if (error instanceof CommerceError && error.code === 'conflict' && error.details.lease_lost === true) {
      return failed('the vault released the card without a passkey approval; the abort guard stopped the smoke before submitting');
    }
    return failed(describeError(error));
  }
}

/**
 * Flow 2: a Viva card booking with no passkey approval and no card consent.
 * The booking and the cinema's payment page are opened; the card step must
 * refuse or the vault must stop at the approval step before anything is
 * prepared, filled or charged.
 */
async function vivaCardFlow(ctx: SmokeContext): Promise<FlowOutcome> {
  const { deps, config, now, identity } = ctx;
  if (!deps.registry.has('cinema')) return skip('the cinema adapter is not configured on this deployment');
  const adapter = deps.registry.get('cinema');
  if (typeof adapter.payByCard !== 'function') return skip('the cinema adapter does not take card payments here');
  if (deps.vault.enabled !== true) return skip('the card vault is off (COMMERCE_CARD_VAULT); the cinema card flow needs it');
  if (deps.provider === undefined) return skip('this deployment has no browser to open the cinema payment page with');
  if (identity === null) return skip('no smoke test account: set COMMERCE_SMOKE_USER_REF to the dedicated test account');
  if (deps.vault.id === 'crossmint') {
    const card = await deps.store.crossmintCard(identity.userRefHash);
    if (card === null) return skip(`no Crossmint card is saved for the smoke test account (${identity.source})`);
  }
  const context: MerchantContext = { userId: identity.userRefHash, city: config.city ?? SMOKE_DEFAULTS.city, device: 'desktop' };
  const { quoted, reason } = await quoteFirstViva(adapter, ctx, 'card', context);
  if (quoted === null) return failed(reason);
  const { terms, pick } = quoted;
  const { showing, slot } = pick;
  if (terms.cinema === undefined) return failed('the cinema quote carried no booking to pay for');
  const orderId = `smoke_${now}_${randomBytes(4).toString('hex')}`;
  const termsHash = hashTerms(terms);
  const quotedLine = `quoted ${showing.film} ${slot.date} ${slot.time} at ${formatMoney(terms.total)} ${terms.total.currency}`;
  // No passkey approval was given for this order, so no card consent is
  // minted: the card step must stop at the approval step.
  const order = smokeOrder({
    id: orderId,
    merchant: 'cinema',
    title: terms.title,
    quantity: terms.quantity,
    total: terms.total,
    maxSpend: terms.total,
    termsHash,
    approval: null,
    userRefHash: identity.userRefHash,
    city: config.city ?? SMOKE_DEFAULTS.city,
    at: now,
  });
  const vault = new SmokeCardVault(deps.vault);
  try {
    const result = await adapter.payByCard(
      order,
      context,
      vault,
      { id: terms.itemId, quantity: terms.quantity },
      terms,
      { aborted: () => false, onTransaction: () => undefined },
    );
    if (vault.placeholders > 0) return failed('the vault reached the card fill without a passkey approval; the smoke stopped it before anything was submitted');
    if (result.kind === 'paid') return failed('the cinema was paid without a passkey approval');
    if (result.kind === 'failed') return failed('the card step failed without a passkey approval; nothing was submitted');
    const next = vault.prepared?.nextAction ?? '';
    if (vault.prepares > 0 && (next === 'verification_required' || next === 'card_allowance_pending')) {
      return ok(
        `${quotedLine}; with no passkey approval and no card consent the vault stopped at the approval step (${next}) and nothing was prepared, filled or charged`,
      );
    }
    if (vault.prepares === 0 && result.kind === 'pending') {
      return ok(
        `${quotedLine}; without a passkey approval the card step refused before the vault was asked${result.handedOff === true ? ' and the cinema’s own page was handed back' : ''}; nothing was prepared, filled or charged`,
      );
    }
    return failed(
      `the card step did not stop at the approval step (kind=${result.kind}, next_action=${next || 'none'}, prepares=${vault.prepares}, placeholders=${vault.placeholders})`,
    );
  } catch (error) {
    if (error instanceof SmokeStop) {
      return failed('the vault reached the card fill without a passkey approval; the smoke stopped it before anything was submitted');
    }
    if (error instanceof CommerceError && error.code === 'approval_required') {
      const next = typeof error.details.next_action === 'string' ? error.details.next_action : '';
      if (next === 'save_card') return failed(`no card is saved in the Crossmint vault for the smoke test account: ${error.message}`);
      return ok(
        `${quotedLine}; without a passkey approval the card step stopped at the approval step${next === '' ? '' : ` (${next})`}; nothing was prepared, filled or charged`,
      );
    }
    return failed(describeError(error));
  }
}

/**
 * Flow 3: Genesis hands its own booking page over. No passkey, no vault call;
 * the page is on Genesis's own hosts and names the showtime's performance code.
 */
async function genesisHandoffFlow(ctx: SmokeContext): Promise<FlowOutcome> {
  const { deps, config, now, identity } = ctx;
  if (!deps.registry.has('cinema')) return skip('the cinema adapter is not configured on this deployment');
  const adapter = deps.registry.get('cinema');
  if (typeof adapter.payByCard !== 'function') return skip('the cinema adapter does not hand Genesis pages over here');
  const branchId = config.genesisBranchId ?? SMOKE_DEFAULTS.genesisBranchId;
  const nowDate = new Date(now);
  const week = await (deps.genesisWeek ?? readGenesisWeek)(branchId, nowDate);
  const candidates = bookableShowings(week, nowDate)
    .filter((showing) => (showing.perfcode ?? '') !== '' && (showing.bookUrl ?? '') !== '')
    .slice(0, 3);
  if (candidates.length === 0) return failed(`${branchId} has no bookable Genesis showtime in the next week`);
  const context: MerchantContext = {
    userId: identity?.userRefHash ?? SMOKE_USER_ID,
    city: config.city ?? SMOKE_DEFAULTS.city,
    device: 'desktop',
  };
  const readQuote = deps.genesisQuote ?? readGenesisQuote;
  let quoted: { terms: QuoteTerms; slot: ShowingSlot } | null = null;
  let lastError: unknown = null;
  for (const showing of candidates) {
    const slot = showingSlot(showing, nowDate);
    if (slot === null) continue;
    try {
      const read = await readQuote(branchId, slot.date, showing.film, slot.time);
      if (read === null || read.tickets.length === 0) continue;
      const terms = await adapter.quote(
        {
          itemId: branchId,
          quantity: 1,
          delivery: { type: 'address', address: config.address ?? SMOKE_ADDRESS },
          showing: {
            film: showing.film,
            date: slot.date,
            time: slot.time,
            tickets: 1,
            ticketType: read.tickets[0]!.name,
            snack: 'none',
          },
          guest: config.guest ?? SMOKE_GUEST,
          mode: 'handoff',
          paymentMethod: 'card',
        },
        context,
      );
      quoted = { terms, slot };
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (quoted === null) {
    return failed(lastError === null ? 'no Genesis showing could be quoted with a ticket price' : `no Genesis showing could be quoted: ${describeError(lastError)}`);
  }
  const { terms, slot } = quoted;
  const booking = terms.cinema;
  if (booking === undefined || typeof booking.bookUrl !== 'string' || booking.bookUrl === '') {
    return failed('the Genesis quote carried no booking page');
  }
  if (adapter.handsOff?.(terms) !== true) {
    return failed('the Genesis quote is not marked as a handoff; the API would open a passkey approval page instead of the cinema page');
  }
  const order = smokeOrder({
    id: `smoke_${now}_${randomBytes(4).toString('hex')}`,
    merchant: 'cinema',
    title: terms.title,
    quantity: terms.quantity,
    total: terms.total,
    maxSpend: terms.total,
    termsHash: hashTerms(terms),
    approval: null,
    userRefHash: identity?.userRefHash ?? SMOKE_USER_ID,
    city: config.city ?? SMOKE_DEFAULTS.city,
    at: now,
  });
  const forbidden = new ForbiddenVault();
  const result = await adapter.payByCard(order, context, forbidden, { id: terms.itemId, quantity: terms.quantity }, terms);
  if (forbidden.called.length > 0) return failed(`the Genesis handoff touched the card vault (${forbidden.called.join(', ')})`);
  if (result.kind !== 'pending' || result.handedOff !== true) return failed(`expected Genesis's own page, got kind=${result.kind}`);
  const page = result.approvalUrl;
  if (typeof page !== 'string' || page === '') return failed('the Genesis handoff returned no payment_url');
  if (!genesisHostAllowed(page)) return failed(`payment_url is not https on Genesis's own hosts: ${page}`);
  if (booking.perfcode && !page.includes(booking.perfcode)) {
    return failed(`payment_url does not name the showtime's performance code ${booking.perfcode}: ${page}`);
  }
  const fetchImpl = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(page, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    return failed(`Genesis's booking page did not answer: ${error instanceof Error ? error.message : 'no answer'}`);
  }
  if (!response.ok) return failed(`Genesis's booking page answered ${response.status}`);
  return ok(
    `no passkey and no vault call; payment_url opens ${booking.film} ${slot.date} ${slot.time} on Genesis's own page (${new URL(page).hostname})`,
  );
}

/**
 * Flow 4: Konga's handoff. The quote prices the item; the cart is filled in
 * the smoke user's signed-in Konga session and the cart link is handed back.
 */
async function kongaHandoffFlow(ctx: SmokeContext): Promise<FlowOutcome> {
  const { deps, config, identity } = ctx;
  if (!deps.registry.has('konga')) return skip('the konga adapter is not configured on this deployment');
  const adapter = deps.registry.get('konga');
  if (identity === null) {
    return skip('no smoke test account: set COMMERCE_SMOKE_USER_REF to the dedicated test account so the smoke knows whose Konga session to use');
  }
  const context: MerchantContext = { userId: identity.userRefHash, city: config.city ?? SMOKE_DEFAULTS.city, device: 'desktop' };
  try {
    const terms = await adapter.quote(
      {
        itemId: config.kongaItemId ?? SMOKE_DEFAULTS.kongaItemId,
        quantity: 1,
        delivery: { type: 'address', address: config.address ?? SMOKE_ADDRESS },
        mode: 'handoff',
      },
      context,
    );
    const placed = await adapter.startOrder(
      {
        terms,
        approvalUrl: 'https://bailey.example/smoke/approve',
        maxSpend: terms.total,
        userRefHash: identity.userRefHash,
      },
      context,
    );
    if (typeof placed.url !== 'string' || placed.url === '') {
      return failed(`the cart was filled but no cart link came back (${placed.merchantOrderId})`);
    }
    return ok(
      `quoted ${formatMoney(terms.total)} ${terms.total.currency}; the cart was filled in the signed-in Konga session and handed back at ${placed.url}`,
    );
  } catch (error) {
    if (error instanceof CommerceError && error.code === 'approval_required' && error.details.login_required === true) {
      return skip(
        `the Konga session is not signed in (${error.message}); the person signs in through Bailey's sign-in link once, then this flow fills the cart`,
      );
    }
    throw error;
  }
}

/**
 * Flow 5: Viva's bank transfer. The booking is created and the account the
 * Nomba page states is read; the page is one the worker watches until it says paid.
 */
async function vivaTransferFlow(ctx: SmokeContext): Promise<FlowOutcome> {
  const { deps, config, now, identity } = ctx;
  if (!deps.registry.has('cinema')) return skip('the cinema adapter is not configured on this deployment');
  const adapter = deps.registry.get('cinema');
  if (typeof adapter.placeTransfer !== 'function') return skip('the cinema adapter does not place bank-transfer bookings here');
  const context: MerchantContext = {
    userId: identity?.userRefHash ?? SMOKE_USER_ID,
    city: config.city ?? SMOKE_DEFAULTS.city,
    device: 'desktop',
  };
  const { quoted, reason } = await quoteFirstViva(adapter, ctx, 'account', context);
  if (quoted === null) return failed(reason);
  const { terms, pick } = quoted;
  const { showing, slot } = pick;
  const order = smokeOrder({
    id: `smoke_${now}_${randomBytes(4).toString('hex')}`,
    merchant: 'cinema',
    title: terms.title,
    quantity: terms.quantity,
    total: terms.total,
    maxSpend: terms.total,
    termsHash: hashTerms(terms),
    approval: null,
    userRefHash: identity?.userRefHash ?? SMOKE_USER_ID,
    city: config.city ?? SMOKE_DEFAULTS.city,
    at: now,
  });
  const placed = await adapter.placeTransfer(order, context, terms);
  const instruction = placed.instruction;
  if (instruction === undefined || instruction.kind !== 'transfer') {
    if (placed.handoff !== undefined) {
      return failed(`the cinema handed its page over instead of stating bank details: ${placed.handoff.url}`);
    }
    return failed('the cinema returned no bank account details for the transfer');
  }
  const missing: string[] = [];
  if (instruction.bank.trim() === '') missing.push('bank');
  if (instruction.accountName.trim() === '') missing.push('account name');
  if (instruction.accountNumber.trim() === '') missing.push('account number');
  if (instruction.amount.units <= 0) missing.push('amount');
  if (missing.length > 0) return failed(`the bank details are incomplete (missing ${missing.join(', ')})`);
  const statusUrl = placed.placed.statusUrl;
  if (statusUrl === null || !paymentWatchUrl(statusUrl)) {
    return failed('the booking returned no payment page the worker can watch until it says paid');
  }
  const orderNumber = placed.placed.orderNumber;
  if (orderNumber === null || orderNumber === '') return failed('the booking returned no booking reference');
  const amount = `${formatMoney(instruction.amount)} ${instruction.amount.currency}`;
  const differs = instruction.amount.currency !== terms.total.currency || instruction.amount.units !== terms.total.units;
  const note = differs ? ` (the quote was ${formatMoney(terms.total)} ${terms.total.currency})` : '';
  return ok(
    `${showing.film} ${slot.date} ${slot.time}: booking ${orderNumber} states ${instruction.bank} account ${maskAccount(instruction.accountNumber)} for ${amount}${note}; the page is one the worker watches until it says paid`,
  );
}

/** The Viva showings the smoke can actually book, cached for this run. */
function vivaPicks(ctx: SmokeContext): Promise<VivaSearch> {
  ctx.viva ??= findVivaPicks(ctx);
  return ctx.viva;
}

async function findVivaPicks(ctx: SmokeContext): Promise<VivaSearch> {
  const branches = ctx.config.vivaBranchIds ?? SMOKE_DEFAULTS.vivaBranchIds;
  const nowDate = new Date(ctx.now);
  const readWeek = ctx.deps.vivaWeek ?? readVivaWeek;
  const readShowtime = ctx.deps.vivaShowtime ?? readVivaShowtime;
  const picks: VivaPick[] = [];
  let lastError: string | null = null;
  for (const branchId of branches) {
    let week: VivaShowing[];
    try {
      week = await readWeek(branchId, nowDate);
    } catch (error) {
      lastError = `${branchId}: ${describeError(error)}`;
      continue;
    }
    for (const showing of bookableShowings(week, nowDate).slice(0, 6)) {
      if (typeof showing.showtimeId !== 'string' || showing.showtimeId === '') continue;
      const slot = showingSlot(showing, nowDate);
      if (slot === null) continue;
      let showtime: VivaShowtime | null = null;
      try {
        showtime = await readShowtime(showing.showtimeId);
      } catch {
        showtime = null;
      }
      const ticketName = bookableVivaTicket(showing, showtime);
      if (ticketName === null) continue;
      picks.push({ branchId, showing, slot, ticketName });
      if (picks.length >= 3) return { picks, error: lastError };
    }
  }
  return { picks, error: lastError };
}

/**
 * A ticket the cinema will book from here: the showtime lists it without a
 * package that asks which type (itemParents). The week price card names the
 * ticket the quote prices, so its name is the one the quote takes.
 */
function bookableVivaTicket(showing: VivaShowing, showtime: VivaShowtime | null): string | null {
  if (showtime === null) return showing.tickets[0]?.name ?? null;
  const fold = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  for (const weekTicket of showing.tickets) {
    const match = showtime.tickets.find((ticket) =>
      fold(ticket.ticketName) === fold(weekTicket.name) || fold(ticket.shortName) === fold(weekTicket.name));
    if (match === undefined) continue;
    if (match.ticketPackage !== null && match.ticketPackage.itemParents.length > 0) continue;
    return weekTicket.name;
  }
  return null;
}

async function quoteViva(
  adapter: MerchantAdapter,
  ctx: SmokeContext,
  pick: VivaPick,
  paymentMethod: string,
  context: MerchantContext,
): Promise<QuoteTerms> {
  return adapter.quote(
    {
      itemId: pick.branchId,
      quantity: 1,
      delivery: { type: 'address', address: ctx.config.address ?? SMOKE_ADDRESS },
      showing: {
        film: pick.showing.film,
        date: pick.slot.date,
        time: pick.slot.time,
        tickets: 1,
        ticketType: pick.ticketName,
        snack: 'none',
      },
      guest: ctx.config.guest ?? SMOKE_GUEST,
      mode: 'handoff',
      paymentMethod,
    },
    context,
  );
}

async function quoteFirstViva(
  adapter: MerchantAdapter,
  ctx: SmokeContext,
  paymentMethod: string,
  context: MerchantContext,
): Promise<{ quoted: { terms: QuoteTerms; pick: VivaPick } | null; reason: string }> {
  const search = await vivaPicks(ctx);
  if (search.picks.length === 0) {
    const branches = (ctx.config.vivaBranchIds ?? SMOKE_DEFAULTS.vivaBranchIds).join(', ');
    return {
      quoted: null,
      reason: search.error === null
        ? `no bookable Viva showtime with a single ticket in the next week at ${branches}`
        : `no Viva schedule could be read: ${search.error}`,
    };
  }
  let lastError: unknown = null;
  for (const pick of search.picks) {
    try {
      const terms = await quoteViva(adapter, ctx, pick, paymentMethod, context);
      return { quoted: { terms, pick }, reason: '' };
    } catch (error) {
      lastError = error;
    }
  }
  return { quoted: null, reason: `no Viva showing could be quoted: ${describeError(lastError)}` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function smokeOrder(input: {
  readonly id: string;
  readonly merchant: string;
  readonly title: string;
  readonly quantity: number;
  readonly total: Money;
  readonly maxSpend: Money;
  readonly termsHash: string;
  readonly approval: Approval | null;
  readonly userRefHash: string;
  readonly city: string;
  readonly at: number;
}): StoredOrder {
  return {
    id: input.id,
    developerId: 'smoke',
    merchant: input.merchant,
    quoteId: `quote_${input.id}`,
    status: 'awaiting_user',
    termsHash: input.termsHash,
    approval: input.approval,
    createdAt: input.at,
    updatedAt: input.at,
    userRefHash: input.userRefHash,
    title: input.title,
    quantity: input.quantity,
    total: input.total,
    maxSpend: input.maxSpend,
    receipt: null,
    payment: null,
    payout: null,
    failureReason: null,
    city: input.city,
    device: 'desktop',
    checkoutUrl: null,
    merchantOrderRef: null,
    statusUrl: null,
    observedAt: null,
    cardPayment: null,
    vaultPayment: null,
    cardIntent: null,
  };
}

function bookableShowings(week: readonly VivaShowing[], now: Date): VivaShowing[] {
  const earliest = now.getTime() + SHOWING_LEAD_MS;
  const out: Array<{ showing: VivaShowing; at: number }> = [];
  for (const showing of week) {
    const at = showingStart(showing, now);
    if (at === null || at < earliest) continue;
    out.push({ showing, at });
  }
  return out.sort((left, right) => left.at - right.at).map((entry) => entry.showing);
}

function showingStart(showing: VivaShowing, now: Date): number | null {
  if (typeof showing.startTime === 'string' && showing.startTime !== '') {
    const at = Date.parse(showing.startTime);
    if (Number.isFinite(at)) return at;
  }
  const slot = showingSlot(showing, now);
  if (slot === null) return null;
  const at = Date.parse(`${slot.date}T${slot.time}:00+01:00`);
  return Number.isFinite(at) ? at : null;
}

/** The Lagos date and clock the cinema's own schedule label names. */
function showingSlot(showing: VivaShowing, now: Date): ShowingSlot | null {
  if (typeof showing.startTime === 'string' && showing.startTime !== '') {
    const at = new Date(showing.startTime);
    if (!Number.isNaN(at.getTime())) {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Lagos',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(at);
      const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
      const date = `${pick('year')}-${pick('month')}-${pick('day')}`;
      const time = `${pick('hour')}:${pick('minute')}`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time)) return { date, time };
    }
  }
  const label = showing.when.trim();
  const clock = /(\d{2}:\d{2})$/.exec(label);
  if (clock === null) return null;
  const time = clock[1]!;
  const date = weekDates(now).find((day) => lagosLabel(day, time) === label);
  return date === undefined ? null : { date, time };
}

function genesisHostAllowed(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && GENESIS_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function maskAccount(accountNumber: string): string {
  const digits = accountNumber.trim();
  if (digits.length <= 4) return digits;
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

function ok(detail: string): FlowOutcome {
  return { status: 'ok', detail };
}

function failed(detail: string): FlowOutcome {
  return { status: 'failed', detail };
}

function skip(detail: string): FlowOutcome {
  return { status: 'skipped', detail };
}

function describeError(error: unknown): string {
  if (error instanceof CommerceError) {
    const details = error.details as Record<string, unknown>;
    const extra: string[] = [];
    if (typeof details.next_action === 'string') extra.push(`next_action=${details.next_action}`);
    if (typeof details.run_id === 'string') extra.push(`run_id=${details.run_id}`);
    if (typeof details.merchant_order_ref === 'string') extra.push(`merchant_order_ref=${details.merchant_order_ref}`);
    return extra.length > 0 ? `${error.code}: ${error.message} (${extra.join(', ')})` : `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return `thrown ${typeof error}`;
}

function limit(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
