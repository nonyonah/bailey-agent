/**
 * The v1 HTTP API. Small and deliberately boring: an API key, exact amounts as
 * decimal text, and a state machine that refuses what it should.
 *
 * No route here moves money. The passkey review site is the only caller of the
 * approval route, and it signs the exact order and terms it verified; chat text
 * can never approve a purchase.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { CommerceError, asCommerceError } from '../core/errors.ts';
import { paymentModeChoices, paymentModeStatement, paymentModesLine } from '../core/paymentmodes.ts';
import { cardDeclineNext, cardDeclineSay, type CardDeclineChoice } from '../core/carddecline.ts';
import { genesisCinemaId } from '../merchants/cinema/genesis.ts';
import { IDENTITY_WHY, identityNextStep } from '../core/identityprompt.ts';
import { searchSupermart } from '../merchants/supermart/search.ts';
import { FLIGHT_NOTE, HOTEL_NOTE, isFlightSearch, isHotelSearch, travelAsk } from '../merchants/travel.ts';
import { isSupermartItemId, supermartQuote, type SupermartQuoteInput } from '../merchants/supermart/quote.ts';
import { readDelivery } from '../merchants/browser/shipping.ts';
import { CHOWDECK_CALLBACK_PATH, clientMetadataDocument } from '../merchants/chowdeck/oauth.ts';
import type { ChowdeckConnections } from '../merchants/chowdeck/connection.ts';
import type { AdapterRegistry, MerchantAdapter, MerchantContext, OrderMode, QuoteTerms, SearchItem, Traveler } from '../core/merchant.ts';
import { processorRail, type PayoutRail, type ProcessorRail } from '../payments/rails.ts';
import { reconcileOrder } from '../jobs/reconcile.ts';
import { convertMoney, formatMoney, parseMoney, type Currency, type Money } from '../core/money.ts';
import { canonicalJson, hashTerms } from '../core/ids.ts';
import { assertNoCardData } from '../core/carddata.ts';
import { mintCardConsent, type CardConsent } from '../core/consent.ts';
import { assertNoChatSecret } from '../core/chatsecret.ts';
import { DisabledVault, type CardVault } from '../payments/vault.ts';
import { cardRailReady, intentCharge, intentChargeExcess, intentLive, intentPaidInFull, type CrossmintOrderIntent, type CrossmintSavedCard, type CrossmintVault } from '../payments/crossmint.ts';
import { eventNamesOurClient, parseAgentcardEvent, verifyAgentcardSignature } from '../payments/vaultwebhook.ts';
import { assertCaps, breachOf, type Caps } from '../core/limits.ts';
import { FixedRate, pinnedRate, type FxRate } from '../core/fx.ts';
import { buyStock } from '../stocks/buy.ts';
import { userWallet } from '../stocks/walletstore.ts';
import {
  planBaseTransfer,
  planSolanaTransfer,
  planSolanaUsdcTransfer,
  readBaseBalance,
  readSolanaBalance,
  validateSend,
  type SendAsset,
} from '../stocks/walletops.ts';
import { basescanTx } from '../stocks/chain.ts';
import { solscanTx } from '../stocks/solana.ts';
import { buySolanaStock } from '../stocks/solanabuy.ts';
import type { StockRuntime } from '../config.ts';
import { attemptView, describePlans, installmentFeePreview, nextRunAt, parseFrequency, planView } from '../stocks/plans.ts';
import { describeTransfers, stockTransferView } from '../stocks/transferlog.ts';
import { portfolioView } from '../stocks/portfolio.ts';
import { parseRule, serializeRule } from '../stocks/signals.ts';
import { remainingThisWeek } from '../stocks/limits.ts';
import {
  capsForPerson,
  defaultPersonLimits,
  limitFields,
  limitsView,
  readPersonLimits,
  rulesForPerson,
  sendCaps,
} from '../stocks/personlimits.ts';
import { approveLink, crossmintCardLink, crossmintCodeLink, crossmintVerifyLink, grantLink, isPasskeyLinkTerms, limitsLink, orderApproveLink, passkeyLink, readApproveLink, readCrossmintCardLink, readCrossmintCodeLink, readCrossmintVerifyLink, readGrantLink, readLimitsLink, readOrderApproveLink, readVaultPageLink } from './limitslink.ts';
import { grantSubject, grantTerms, grantTermsHash, grantView, readGrantRequest } from '../core/grants.ts';
import { CARD_LIMIT, cardPresetName, readCardLimit, type VaultCardView, type VaultPresets } from '../payments/vaultpreset.ts';
import type { VaultCheckouts } from '../payments/vaultcheckout.ts';
import type { SignupPolicy } from '../config.ts';
import { payOrderWithVault, type VaultOrderPayment, type VaultOrderPaymentInput } from '../payments/vaultflow.ts';
import { AGENT_PROFILE_PATH, agentProfile } from '../merchants/ucp/profile.ts';
import { StoreResolver } from '../merchants/resolver.ts';
import { buyAtUcpStore } from '../merchants/ucp/buy.ts';
import { choosePayment, completeTransferOrder, reachCardForm } from '../merchants/browser/checkout.ts';
import { observeBrowserOrder } from '../jobs/observe.ts';
import { paymentWatchUrl } from '../payments/pagewatch.ts';
import { quotePage } from '../merchants/browser/quote.ts';
import { readDeliveryAddress } from '../core/address.ts';
import type { UcpPurchases } from '../payments/sapiom.ts';
import { randomUUID } from 'node:crypto';
import type { BrowserProvider } from '../browser/session.ts';
import { APPROVAL_WINDOW_MS, PASSKEY_RESET_WINDOW_MS, Passkeys, passkeyOrigin } from '../stocks/passkeys.ts';
import { normaliseTerms, termsHash, type SendTerms } from '../stocks/sendterms.ts';
import { webAppAt, type WebApp } from './web.ts';
import { buildSolTransfer } from '../swaps/transfer.ts';
import { SOLANA_USDC, associatedTokenAddress } from '../swaps/spl.ts';
import { approvalCovers, TERMINAL_STATUSES, type OrderStatus } from '../core/order.ts';
import type { MerchantQueue } from '../jobs/queue.ts';
import type { RepeatGrant, Store, StoredOrder, StoredPayment, StoredPayout } from '../core/store.ts';
import { orderUpdatedPayload, verify, type WebhookSender } from './webhooks.ts';
import { StoreSigninRelay, SigninRelay, signinPage, type StoreSigninMerchant } from './signin.ts';
import { swapPage } from './swap-page.ts';
import { JupiterSwaps, SWAP_MINTS, formatUnits, fromSymbol, SOL, USDC } from '../swaps/jupiter.ts';
import { privySolanaFromEnv } from '../payments/privysolana.ts';
import { randomBytes } from 'node:crypto';
import {
  CONSOLE_COOKIE,
  CONSOLE_TTL_SECONDS,
  consoleCookie,
  consoleData,
  consolePage,
  loginPage,
  readConsoleCookie,
} from './console.ts';

export interface ApiOptions {
  readonly store: Store;
  readonly registry: AdapterRegistry;
  /** Salt for hashing user_ref values. Never logged, never stored. */
  readonly userSalt: string;
  /** HMAC secret the passkey review site uses to mint an approval assertion. */
  readonly approvalSecret: string;
  /** Where an approval link points: the passkey review site. */
  readonly reviewBaseUrl: string;
  /** Caps per developer. Static in v1; the console edits limits later. Called with no developer, the deployment's own caps. */
  readonly caps: (developerId?: string) => Caps;
  /**
   * The naira-per-dollar rate the caps, the card limit and the search convert at.
   * Left out, the rate pinned in COMMERCE_NGN_PER_USD (or 1,600) is used.
   */
  readonly fx?: FxRate;
  readonly webhooks?: WebhookSender;
  /** Serialises slow merchant work so one store cannot starve the others. */
  readonly queue?: MerchantQueue;
  /** The card rail, when the operator turned one on. */
  readonly vault?: CardVault;
  /**
   * The JWKS Crossmint fetches to verify our user JWTs (custom auth tokens):
   * the public half of the same key the tokens are signed with.
   */
  readonly crossmintJwks?: { readonly keys: ReadonlyArray<Record<string, unknown>> };
  readonly vaultSessions?: { create(externalUserId?: string): Promise<{ id: string; url: string; poll_interval: number; expires_at: string; status: string; user_id: string | null; test_mode: boolean }>;
                        read(id: string): Promise<{ id: string; url: string; poll_interval: number; expires_at: string; status: string; user_id: string | null; test_mode: boolean }> } | null;
  /** The vault's presets: where a cap a person sets on their card is kept, and by whom it is enforced. */
  readonly vaultPresets?: VaultPresets | null;
  /** How a Supermart item is quoted; the store's own product page unless a test stands in. */
  readonly supermartQuote?: (input: SupermartQuoteInput) => Promise<QuoteTerms>;
  /** The vault's checkout authorizations: a stored card paying a store's own checkout. */
  readonly vaultCheckouts?: VaultCheckouts | null;
  /** How a vault payment is driven; the store's own checkout unless a test stands in. */
  readonly vaultPay?: (input: VaultOrderPaymentInput) => VaultOrderPayment;
  /** Agentcard's signing secret for its webhooks, and our client id so other clients' events are ignored. */
  readonly vaultWebhook?: { readonly secret: string; readonly clientId: string | null } | null;
  /** The leg that can buy from a store speaking UCP, when the operator set a vault key. */
  readonly payments?: UcpPurchases;
  /** How long after a run started an explicit card retry waits before starting again. */
  readonly cardRetryGraceMs?: number;
  /** The rail that pays a merchant's transfer instruction, when the operator set one. */
  readonly payout?: PayoutRail;
  /** How a Nomba or Paystack checkout page is read; tests stand in for the network. */
  readonly readPayment?: typeof import('../payments/pagewatch.ts').readPaymentPage;
  /** Overrides the env-built Privy Solana signer; tests pass a fake, production leaves it unset. */
  readonly privy?: { address(): Promise<string>; signAndSend(transaction: string, caip2?: string): Promise<{ signature: string; transactionId: string | null }> } | null;
  /** The Solana RPC, when a test needs to answer for the chain instead of reaching it. */
  readonly solanaFetch?: typeof fetch;
  /** Which processor settles an order. Defaults to the processors themselves. */
  readonly rail?: (id: 'paystack' | 'flutterwave') => ProcessorRail | null;
  /** Tokenized-stock DCA, when the operator turned it on. */
  readonly stocks?: StockRuntime;
  /** The browser, when this deployment can quote a store it has no adapter for. */
  readonly provider?: BrowserProvider;
  /** The remote MCP endpoint, when a browser client should be able to reach it. */
  readonly mcpHttp?: { handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> };
  /**
   * Where this API is reachable from the internet, for links a person opens in
   * a browser. Unset means the request's own host, which is wrong only when a
   * tool calls over loopback.
   */
  readonly publicUrl?: string;
  /**
   * Every origin this deployment serves pages on, for the passkey ceremonies:
   * a passkey is bound to the site it was made on, so a page opened on any of
   * these domains asks for a passkey for that same domain. The public URL's
   * own origin is always included.
   */
  readonly passkeyOrigins?: readonly string[];
  /** A store a person connects with OAuth, when the operator configured one. */
  readonly chowdeck?: ChowdeckConnections | null;
  /** The built web app (frontend/dist), when this deployment serves the pages. */
  readonly web?: WebApp;
  /**
   * Whether the sign-in path a person will be sent through actually works, so
   * "connecting an agent fails" can be answered from a browser tab.
   */
  readonly signIn?: 'ready' | 'not_configured' | 'unregistered' | 'unreachable';
  /**
   * Whether an unsigned visitor may mint themselves a test-mode key. Meant for a
   * mock-network deployment a judge has to be able to try without asking anyone.
   */
  /**
   * Who may mint a key: closed unless asked, `open` only on the test network, or
   * `secret` for whoever presents the operator's sign-up secret.
   */
  readonly signup?: SignupPolicy | boolean;
  readonly now?: () => number;
}

const MAX_BODY = 64 * 1024;
const CONSOLE_NOTICES: Record<string, string> = {
  saved: 'Webhook URL saved.',
  'bad-url': 'That webhook URL was refused: it must be https.',
  'test-on': 'Test mode is on.',
  'test-off': 'Test mode is off.',
};
const CLIENT_SOURCES = new Set(['bailey', 'mcp', 'sdk', 'rest']);
const APPROVAL_WINDOW_SECONDS = 120;
/**
 * The id Crossmint gives a saved card: a UUID today, and the older `pm_…` form
 * some of its docs still show. Anything else is not a payment method id.
 */
const PAYMENT_METHOD_ID = /^(?:pm_[A-Za-z0-9_-]{4,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/**
 * How long a quote stays readable once a link has been handed to the person.
 *
 * A quote is short-lived because a price is only good for minutes, but the person
 * answering an add-card, approval or identity link takes as long as they take; the
 * terms are kept for a day so the order can still be confirmed when they come back.
 */
const LINK_QUOTE_HOLD_MS = 24 * 60 * 60_000;
/** How long the lease to run a vault checkout for one order lasts; renewed while the run is alive. */
const VAULT_RUN_LEASE_MS = 120_000;
/** How long a payout claim with no processor id is treated as fresh before the rail is asked by its reference. */
const PAYOUT_CLAIM_TTL_MS = 2 * 60_000;
/** How long one instance's claim to start a card run on an order lasts. */
const CARD_RUN_LEASE_MS = 60_000;
/**
 * The order lease both paying routes take: a card run (`pay_card`) and a vault
 * checkout (`pay_with_vault`) for the same order contend on this one lock, so
 * one order is never placed or charged by two runs at once whichever route asks.
 */
const PAY_LEASE = 'pay';

/** The rail a stock request names. Base stays the default so no old caller changes. */
export function chainOf(value: unknown): 'base' | 'solana' {
  const raw = String(value ?? 'base').trim().toLowerCase();
  if (raw === '' || raw === 'base') return 'base';
  if (raw === 'solana') return 'solana';
  throw new CommerceError('invalid_input', 'chain must be base or solana');
}

function asAmount(money: Money): { amount: string; currency: Currency } {
  return { amount: formatMoney(money), currency: money.currency };
}

/**
 * A card order has no approval page of ours: the vault's own charge is the
 * consent, so it is recorded as the approval before the payment can be.
 */
async function recordVaultApproval(
  store: Store,
  developerId: string,
  order: StoredOrder,
  authorizationId: string,
  at: number,
): Promise<void> {
  if (approvalCovers(order)) return;
  await store.recordEvent(developerId, order.id, { type: 'approval_verified', actor: 'human' }, {
    now: at,
    approval: { challengeId: `vault_${authorizationId}`, verifiedAt: at, termsHash: order.termsHash },
  });
}

/** One saved card, as the pages and the developer API read it. */
interface SavedCardView {
  payment_method_id: string;
  linked_at: string;
  brand: string | null;
  last4: string | null;
  expiry_month: number | null;
  expiry_year: number | null;
  default: boolean;
}

/**
 * The cards a person has saved, newest first, with the one Bailey pays with
 * next marked. The vault's own list fills in a brand and last four for a card
 * filed before those were stored; when the vault cannot list them, the cards
 * filed here are still returned by id.
 */
async function savedCardsFor(
  store: Store,
  vault: CrossmintVault | null,
  userRefHash: string,
  defaultPaymentMethodId: string | null,
): Promise<SavedCardView[]> {
  const rows = await store.crossmintCards(userRefHash).catch(() => []);
  const needsDetails = rows.some((row) => row.brand === null || row.last4 === null || row.expMonth === null || row.expYear === null);
  let details: CrossmintSavedCard[] = [];
  if (needsDetails && vault !== null && typeof vault.listPaymentMethods === 'function') {
    details = await vault.listPaymentMethods(userRefHash).catch(() => []);
  }
  const byId = new Map(details.map((card) => [card.paymentMethodId, card]));
  return rows.map((row) => {
    const known = byId.get(row.paymentMethodId);
    return {
      payment_method_id: row.paymentMethodId,
      linked_at: new Date(row.linkedAt).toISOString(),
      brand: row.brand ?? known?.brand ?? null,
      last4: row.last4 ?? known?.last4 ?? null,
      expiry_month: row.expMonth ?? known?.expMonth ?? null,
      expiry_year: row.expYear ?? known?.expYear ?? null,
      default: row.paymentMethodId === defaultPaymentMethodId,
    };
  });
}

/**
 * An order whose payment is on record: paid, or placed/shipped with the receipt
 * that proves the payment landed. A status alone is never the evidence.
 */
function orderPaidOnRecord(order: StoredOrder): boolean {
  if (order.status === 'paid') return true;
  return (order.status === 'placed' || order.status === 'shipped') && order.receipt !== null;
}

/**
 * A saved card is only filed for the person whose vault holds it: the vault's
 * own list is the ownership record. A vault that cannot list its cards is
 * skipped, and the register call itself runs as the card's owner.
 */
async function assertVaultOwnsCard(vault: CrossmintVault, userRefHash: string, paymentMethodId: string): Promise<void> {
  const list = (vault as { listPaymentMethods?: (userRefHash: string) => Promise<CrossmintSavedCard[]> }).listPaymentMethods;
  // Ownership is proven by the vault's own list, never assumed: a vault that
  // cannot be read fails closed rather than filing a card nobody proved is theirs.
  if (typeof list !== 'function') {
    throw new CommerceError('rail_unavailable', 'the card vault cannot confirm that card belongs to this person; nothing was linked');
  }
  const cards = await list.call(vault, userRefHash).catch(() => null);
  if (cards === null) {
    throw new CommerceError('rail_unavailable', 'the card vault could not be reached to confirm that card belongs to this person; nothing was linked');
  }
  if (!cards.some((card) => card.paymentMethodId === paymentMethodId)) {
    throw new CommerceError('not_found', 'that card is not saved in this person’s vault; nothing was linked');
  }
}

function orderView(order: StoredOrder, approvalRequired = order.status === 'awaiting_user' && !approvalCovers(order) && order.selfPays !== true, cardPayment?: Record<string, unknown>) {
  const cardStatus = typeof cardPayment?.status === 'string' ? cardPayment.status : undefined;
  return {
    order_id: order.id,
    status: order.status,
    // The card run's own state, so a status read says paying, pending, paid or
    // failed while the order itself waits for the payment to land.
    ...(cardStatus === undefined
      ? {}
      : {
          card_payment: {
            status: cardStatus,
            ...(typeof cardPayment?.reason === 'string' ? { reason: cardPayment.reason } : {}),
            ...(typeof cardPayment?.started_at === 'number' ? { started_at: new Date(cardPayment.started_at).toISOString() } : {}),
            ...(typeof cardPayment?.settled_at === 'number' ? { settled_at: new Date(cardPayment.settled_at).toISOString() } : {}),
            ...(cardPayment?.overcharged !== undefined ? { overcharged: cardPayment.overcharged } : {}),
          },
        }),
    merchant: order.merchant,
    title: order.title,
    quantity: order.quantity,
    total: asAmount(order.total),
    max_spend: asAmount(order.maxSpend),
    approval_required: approvalRequired,
    approved: approvalCovers(order),
    receipt: order.receipt,
    ...(order.failureReason === null ? {} : { failure_reason: order.failureReason }),
    created_at: new Date(order.createdAt).toISOString(),
    updated_at: new Date(order.updatedAt).toISOString(),
  };
}

const SOL_RPC: Record<string, string> = {
  mainnet: 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
};

/** The newest blockhash, read over the same RPC the balance comes from. */
async function latestBlockhash(network: 'mainnet' | 'devnet', fetchImpl: typeof fetch = fetch): Promise<string> {
  const response = await fetchImpl(SOL_RPC[network]!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestBlockhash', params: [{ commitment: 'confirmed' }] }),
    signal: AbortSignal.timeout(6000),
  });
  const body = (await response.json()) as { result?: { value?: { blockhash?: string } } };
  const blockhash = body.result?.value?.blockhash;
  if (!blockhash) throw new CommerceError('store_unavailable', 'the Solana RPC did not return a blockhash');
  return blockhash;
}

/** Whether an account exists on chain, read over the same RPC the blockhash comes from. */
async function accountExists(network: 'mainnet' | 'devnet', address: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const response = await fetchImpl(SOL_RPC[network]!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address, { encoding: 'base64' }] }),
    signal: AbortSignal.timeout(6000),
  });
  const body = (await response.json()) as { result?: { value?: unknown } };
  if (body.result === undefined) throw new CommerceError('store_unavailable', 'the Solana RPC did not answer');
  return body.result.value !== null && body.result.value !== undefined;
}

/** Reads the agent wallet on both networks so a deposit can be confirmed, not guessed. */
async function solBalances(address: string, fetchImpl: typeof fetch = fetch): Promise<Record<string, number | null>> {
  const read = async (network: string) => {
    try {
      const response = await fetchImpl(SOL_RPC[network]!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address] }),
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { result?: { value?: number } };
      const lamports = body.result?.value;
      return typeof lamports === 'number' ? Number((lamports / 1e9).toFixed(9)) : null;
    } catch {
      return null;
    }
  };
  const [mainnet, devnet] = await Promise.all([read('mainnet'), read('devnet')]);
  return { mainnet, devnet };
}

export function createApiServer(options: ApiOptions) {
  const { store } = options;
  const now = () => options.now?.() ?? Date.now();
  // Base only unless the runtime says Solana is in use. A deployment with no
  // stocks runtime at all (tests of the swap routes) keeps them as they were.
  const solanaEnabled = options.stocks?.solanaEnabled ?? true;
  const solanaOff = () => new CommerceError('merchant_unsupported', 'Solana is switched off on this deployment; only Base is in use');

  const resolver = new StoreResolver({ ...(options.registry ? { adapters: options.registry } : {}) });

  const send = (response: ServerResponse, status: number, body: unknown) => {
    const raw = JSON.stringify(body);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(raw),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    response.end(raw);
  };

  const sendHtml = (response: ServerResponse, status: number, html: string) => {
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      // No script at all on the console, and forms may only post back here.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(html);
  };

  /**
   * Stock mutations on mainnet carry the person's approval, signed by the review
   * site exactly as an order approval is: a timestamped HMAC over the canonical
   * terms. The mock network skips this on purpose, so a first run needs no wallet.
   */
  /**
   * Card payments in flight, by order. A store's own checkout is driven in a browser
   * and takes longer than a request will wait, so the run is started once and read
   * back until it settles.
   */
  const cardPayments = new Map<string, Record<string, unknown>>();
  /** The card run state for an order: the live run, else what the order recorded. */
  const cardStateFor = (order: Pick<StoredOrder, 'id' | 'cardPayment'>): Record<string, unknown> | undefined =>
    cardPayments.get(order.id) ?? order.cardPayment ?? undefined;
  /**
   * A persisted run never carries our own signed links: they are bearer tokens
   * for this person's vault, so the order keeps only a marker and the link is
   * minted fresh on read. Links a vault itself issued are not ours to mint and
   * stay as they are.
   */
  const redactRunLinks = (state: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...state };
    const signed = (value: unknown, path: RegExp): boolean => typeof value === 'string' && path.test(value);
    if (signed(out.approval_url, /\/crossmint\/(verify|card)\?/)) {
      out.approval_link = /\/crossmint\/card\?/.test(String(out.approval_url)) ? 'crossmint_card' : 'crossmint_verify';
      delete out.approval_url;
    } else if (signed(out.approval_url, /\/approve\?order=/)) {
      out.approval_link = 'order_approve';
      delete out.approval_url;
    }
    if (signed(out.verification_url, /\/crossmint\/verify\?/)) {
      out.verification_link = 'crossmint_verify';
      delete out.verification_url;
    } else if (signed(out.verification_url, /\/crossmint\/code\?/)) {
      out.verification_link = 'crossmint_code';
      delete out.verification_url;
    }
    if (signed(out.add_card_url, /\/crossmint\/card\?/)) {
      out.add_card_link = 'crossmint_card';
      delete out.add_card_url;
    }
    if (out.approval_link !== undefined || out.verification_link !== undefined || out.add_card_link !== undefined) out.links_redacted = true;
    return out;
  };

  /** Re-mint the signed links a persisted run carried, for this request's origin. */
  const restoreRunLinks = (order: Pick<StoredOrder, 'id' | 'userRefHash' | 'termsHash'>, state: Record<string, unknown>, origin: string, at: number): Record<string, unknown> => {
    if (state.links_redacted !== true) return state;
    const out: Record<string, unknown> = { ...state };
    const intentId = typeof out.card_transaction === 'string' && out.card_transaction !== ''
      ? out.card_transaction
      : (typeof out.order_intent_id === 'string' ? out.order_intent_id : '');
    if (out.approval_link === 'order_approve') {
      out.approval_url = orderApproveLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, orderId: order.id, termsHash: order.termsHash, now: at }).url;
    }
    if (out.approval_link === 'crossmint_verify' && intentId !== '') {
      out.approval_url = crossmintVerifyLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, orderIntentId: intentId, now: at }).url;
    }
    if (out.approval_link === 'crossmint_card') {
      out.approval_url = crossmintCardLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, now: at }).url;
    }
    if (out.verification_link === 'crossmint_verify' && intentId !== '') {
      out.verification_url = crossmintVerifyLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, orderIntentId: intentId, now: at }).url;
    }
    if (out.verification_link === 'crossmint_code' && typeof out.request_id === 'string' && out.request_id !== '') {
      out.verification_url = crossmintCodeLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, orderId: order.id, requestId: out.request_id, now: at }).url;
    }
    if (out.add_card_link === 'crossmint_card') {
      out.add_card_url = crossmintCardLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, now: at }).url;
    }
    return out;
  };

  /**
   * Keep the card run state in memory and on the order, so a restart still
   * knows it. A write that fails is never silent: the state carries the warning
   * so every answer built from it says the run was not persisted.
   */
  const rememberCardPayment = async (developerId: string, orderId: string, state: Record<string, unknown>): Promise<boolean> => {
    cardPayments.set(orderId, state);
    const saved = await store.setCardPayment(developerId, orderId, redactRunLinks(state)).then(() => true).catch(() => false);
    if (!saved) {
      state.persisted = false;
      state.persistence_warning = 'the card run state could not be saved on the order; a restart will not know this run — read the order and the vault before charging again';
    } else {
      delete state.persisted;
      delete state.persistence_warning;
    }
    return saved;
  };
  /**
   * Orders whose card payment is being set up right now, from the moment the
   * request claims it to the moment the run is registered. A second request
   * for the same order answers the run instead of starting another.
   */
  const cardStarts = new Set<string>();
  /**
   * Orders whose transfer payout is being sent right now: the claim is taken
   * before the rail is called, so a second request cannot send a second payout.
   */
  const payTransferStarts = new Set<string>();

  const requireApproval = (request: IncomingMessage, body: Record<string, unknown>, userRefHash: string, action: string) => {
    const header = String(request.headers['x-approval-signature'] ?? '');
    const payload = canonicalJson({ action, user_ref_hash: userRefHash, terms: body });
    if (!verify(options.approvalSecret, payload, header, now(), APPROVAL_WINDOW_SECONDS)) {
      let debitPreview: ReturnType<typeof installmentFeePreview> | undefined;
      if (action === 'stock_buy' || action === 'stock_plan_create') {
        try {
          debitPreview = installmentFeePreview(parseMoney(String(body.amount ?? ''), 'USD').units);
        } catch {
          debitPreview = undefined;
        }
      }
      throw new CommerceError(
        'approval_required',
        `this needs the person's passkey approval first (${action}); nothing was changed`,
        debitPreview === undefined ? {} : { debit_preview: debitPreview },
      );
    }
  };

  /**
   * A closed order cannot be charged or placed again: its hold is already
   * released, and an approval left on it is not permission to spend after that.
   */
  const assertOpen = (order: StoredOrder, action: string) => {
    if (TERMINAL_STATUSES.includes(order.status)) {
      throw new CommerceError('conflict', `this order is ${order.status} and cannot ${action}`);
    }
  };

  /**
   * Keep a quote's terms readable while the person answers an approval link, for
   * a day from the order — never longer: asking again does not push the hold out.
   */
  const holdQuoteForLink = async (developerId: string, order: StoredOrder, terms: QuoteTerms, at: number): Promise<void> => {
    const until = Math.max(terms.expiresAt, order.createdAt + LINK_QUOTE_HOLD_MS);
    if (until <= terms.expiresAt) return;
    await store.rememberQuote(developerId, order.quoteId, { ...terms, expiresAt: until }, at).catch(() => undefined);
  };

  /**
   * Whether this order is a card order — one a card is charged for, here or on
   * the merchant's own page while the vault is on. A cinema card order counts
   * like any other even though the cinema takes the card on its own page.
   */
  const cardOrderFor = (order: StoredOrder, terms: QuoteTerms | null): boolean => {
    if (terms === null) return order.selfPays !== true;
    const selfPays = order.selfPays === true || adapterFor(order.merchant)?.selfPays === true;
    return terms.paymentMethod === 'vaulted_card' || (selfPays && terms.paymentMethod !== 'account' && options.vault?.enabled === true);
  };

  /**
   * Whether an order still waits on the person's own passkey: a card order that
   * is awaiting them and carries no approval yet, cinema orders included.
   */
  const cardApprovalNeeded = async (order: StoredOrder): Promise<boolean> => {
    if (approvalCovers(order) || order.status !== 'awaiting_user') return false;
    if (order.merchant === 'konga' || order.merchant === 'jumia') return false;
    const terms = await store.quoteForOrder(order.developerId, order.quoteId).catch(() => null);
    if (isGenesisTerms(terms)) return false;
    return cardOrderFor(order, terms);
  };

  /**
   * The approval link a card order waits on, when it waits on one: the person's
   * own passkey over this exact order and total, before any card is charged.
   * The link lives for a day, so the quote's terms are held for that day too:
   * the quote's own ninety seconds run out long before the person approves.
   */
  const pendingOrderApproval = async (order: StoredOrder, origin: string): Promise<{ url: string; expires_at: string } | null> => {
    if (approvalCovers(order) || order.status !== 'awaiting_user') return null;
    if (order.merchant === 'konga' || order.merchant === 'jumia') return null;
    const terms = await store.quoteForOrder(order.developerId, order.quoteId).catch(() => null);
    if (terms === null || isGenesisTerms(terms)) return null;
    if (!cardOrderFor(order, terms)) return null;
    await holdQuoteForLink(order.developerId, order, terms, now());
    return orderApproveLink({
      secret: options.approvalSecret,
      origin,
      userRefHash: order.userRefHash,
      orderId: order.id,
      termsHash: order.termsHash,
      now: now(),
    });
  };

  /** Whether these terms are a Genesis cinema booking: cards only, on Genesis's own payment page. */
  const isGenesisTerms = (terms: QuoteTerms | null | undefined): boolean =>
    terms?.cinema !== undefined && genesisCinemaId(terms.cinema.branchId) !== null;

  /** The adapter for a merchant, when this deployment has one registered. */
  const adapterFor = (merchant: string): MerchantAdapter | null => {
    if (typeof options.registry.has === 'function' && !options.registry.has(merchant)) return null;
    try {
      return options.registry.get(merchant) ?? null;
    } catch {
      return null;
    }
  };

  /**
   * An order of this developer, and of this person when the caller names one.
   * Endpoints that always act for one person (`required`) refuse a call that
   * names nobody: a key shared by many people is not proof of whose order it is.
   */
  const assertOrderOwner = (order: StoredOrder, userRef: unknown, required = false): void => {
    const ref = typeof userRef === 'string' ? userRef.trim() : '';
    if (ref === '') {
      if (required) throw new CommerceError('invalid_input', 'user_ref is required: this order belongs to one person, and only their own call may act on it');
      return;
    }
    if (store.userRefHash(ref, options.userSalt) !== order.userRefHash) {
      throw new CommerceError('not_found', 'no such order');
    }
  };

  /** Refuse to charge a card for an order the person has not approved with their passkey. */
  const requireOrderApproval = (order: StoredOrder, origin: string, tool: string): void => {
    if (approvalCovers(order)) return;
    const link = orderApproveLink({
      secret: options.approvalSecret,
      origin,
      userRefHash: order.userRefHash,
      orderId: order.id,
      termsHash: order.termsHash,
      now: now(),
    });
    throw new CommerceError(
      'approval_required',
      `the person must approve this order with their passkey before the card is charged: send them approval_url as a message of its own, then call ${tool} with this order id again after they approve. Nothing is charged before that.`,
      { order_id: order.id, approval_url: link.url, expires_at: link.expires_at },
    );
  };

  // The swap page needs a wallet library and one RPC host; every other page stays script-free.
  const sendHtmlScripted = (response: ServerResponse, status: number, html: string) => {
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://esm.sh; " +
        "connect-src 'self' https://api.mainnet-beta.solana.com https://esm.sh; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(html);
  };

  const cookiesOf = (request: IncomingMessage): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const part of String(request.headers.cookie ?? '').split(';')) {
      const at = part.indexOf('=');
      if (at <= 0) continue;
      out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
    }
    return out;
  };

  /** A form body. Small, url-encoded, and refused past the same ceiling as JSON. */
  const readForm = (request: IncomingMessage) =>
    new Promise<Record<string, string>>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new CommerceError('invalid_input', 'form body is too large'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        const parsed = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const out: Record<string, string> = {};
        for (const [key, value] of parsed) out[key] = value;
        resolve(out);
      });
      request.on('error', reject);
    });

  const readBody = (request: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new CommerceError('invalid_input', 'request body is too large'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (chunks.length === 0) return resolve({});
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        } catch {
          return reject(new CommerceError('invalid_input', 'body must be valid JSON'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new CommerceError('invalid_input', 'body must be a JSON object'));
        }
        // Card data never travels over HTTP: the vault types it into the page.
        // Its own catch, so the refusal reaches the caller naming the field it found
        // rather than being reported as a malformed body.
        try {
          assertNoCardData(parsed);
        } catch (error) {
          return reject(error);
        }
        resolve(parsed as Record<string, unknown>);
      });
      request.on('error', reject);
    });

  /** The bytes as sent. A signature over JSON is a signature over these exact bytes. */
  const readRawBody = (request: IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new CommerceError('invalid_input', 'request body is too large'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });

  const authenticate = async (request: IncomingMessage) => {
    const header = String(request.headers.authorization ?? '');
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : header;
    const key = (request.headers['x-api-key'] as string | undefined) ?? bearer;
    const developer = key ? await store.developerByKey(key) : null;
    if (!developer) throw new CommerceError('unauthorized', 'a valid API key is required');
    return developer;
  };

  const clientOf = (request: IncomingMessage) => {
    const header = String(request.headers['x-client'] ?? 'rest').toLowerCase();
    return (CLIENT_SOURCES.has(header) ? header : 'rest') as 'bailey' | 'mcp' | 'sdk' | 'rest';
  };

  const userRefOf = (body: Record<string, unknown>, required: boolean): string | null => {
    const value = body.user_ref;
    if (value === undefined || value === null) {
      if (required) throw new CommerceError('invalid_input', 'user_ref is required on this endpoint');
      return null;
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
      throw new CommerceError('invalid_input', 'user_ref must be 1 to 200 characters');
    }
    return value;
  };

  const merchantOf = (itemId: string) => {
    // The prefix names the adapter, so a second store needs no change here.
    const colon = itemId.indexOf(':');
    const merchant = colon > 0 ? itemId.slice(0, colon) : '';
    if (!merchant || !options.registry.list().some((adapter) => adapter.id === merchant)) {
      throw new CommerceError('not_found', 'unknown item id');
    }
    return merchant;
  };

  const contextOf = (
    developerId: string,
    ref: string | null,
    city?: string,
    device: 'desktop' | 'mobile' = 'desktop',
    extra: { country?: string; currency?: string; address?: string } = {},
  ): MerchantContext => ({
    userId: store.userRefHash(ref ?? developerId, options.userSalt),
    city: city ?? 'Lagos',
    device,
    ...(extra.country ? { country: extra.country } : {}),
    ...(extra.currency ? { currency: extra.currency } : {}),
    ...(extra.address ? { address: extra.address } : {}),
    // Named in a refusal, never in a read: what a connection was filed under.
    userRef: ref,
  });

  // A country as a person says it ("Nigeria", "NG") to the ISO code the shelves
  // and the global catalogue read. Unknown names stay empty rather than guessed.
  const COUNTRY_CODES: Record<string, string> = {
    nigeria: 'NG', ghana: 'GH', kenya: 'KE', 'south africa': 'ZA', egypt: 'EG', tanzania: 'TZ', uganda: 'UG',
    rwanda: 'RW', cameroon: 'CM', 'ivory coast': 'CI', "côte d'ivoire": 'CI', senegal: 'SN', ethiopia: 'ET',
    zambia: 'ZM', zimbabwe: 'ZW', botswana: 'BW', namibia: 'NA', malawi: 'MW', mozambique: 'MZ', angola: 'AO',
    'united states': 'US', 'united states of america': 'US', usa: 'US', 'united kingdom': 'GB', uk: 'GB',
    'great britain': 'GB', england: 'GB', canada: 'CA', australia: 'AU', 'new zealand': 'NZ', ireland: 'IE',
    germany: 'DE', france: 'FR', netherlands: 'NL', spain: 'ES', italy: 'IT', portugal: 'PT', belgium: 'BE',
    switzerland: 'CH', austria: 'AT', sweden: 'SE', norway: 'NO', denmark: 'DK', finland: 'FI', poland: 'PL',
    'czech republic': 'CZ', czechia: 'CZ', greece: 'GR', turkey: 'TR', 'türkiye': 'TR', russia: 'RU', ukraine: 'UA',
    'united arab emirates': 'AE', uae: 'AE', 'saudi arabia': 'SA', india: 'IN', pakistan: 'PK', bangladesh: 'BD',
    china: 'CN', japan: 'JP', 'south korea': 'KR', singapore: 'SG', malaysia: 'MY', indonesia: 'ID',
    philippines: 'PH', thailand: 'TH', vietnam: 'VN', brazil: 'BR', mexico: 'MX', argentina: 'AR', chile: 'CL',
    colombia: 'CO', peru: 'PE',
  };
  const countryCodeOf = (value: string): string => {
    const raw = value.trim().toLowerCase();
    if (raw === '') return '';
    if (/^[a-z]{2}$/.test(raw)) return raw.toUpperCase();
    return COUNTRY_CODES[raw] ?? '';
  };
  // The money a country spends, for the shelves that price in a local currency.
  // An unknown country leaves it empty so the shelf infers it from the country.
  const CURRENCY_BY_COUNTRY: Record<string, string> = {
    NG: 'NGN', GH: 'GHS', KE: 'KES', ZA: 'ZAR', EG: 'EGP', TZ: 'TZS', UG: 'UGX', RW: 'RWF', CM: 'XAF', CI: 'XOF',
    SN: 'XOF', ET: 'ETB', ZM: 'ZMW', ZW: 'USD', BW: 'BWP', NA: 'NAD', MW: 'MWK', MZ: 'MZN', AO: 'AOA',
    US: 'USD', GB: 'GBP', CA: 'CAD', AU: 'AUD', NZ: 'NZD', IE: 'EUR', DE: 'EUR', FR: 'EUR', NL: 'EUR', ES: 'EUR',
    IT: 'EUR', PT: 'EUR', BE: 'EUR', AT: 'EUR', FI: 'EUR', GR: 'EUR', CH: 'CHF', SE: 'SEK', NO: 'NOK', DK: 'DKK',
    PL: 'PLN', CZ: 'CZK', TR: 'TRY', RU: 'RUB', UA: 'UAH', AE: 'AED', SA: 'SAR', IN: 'INR', PK: 'PKR', BD: 'BDT',
    CN: 'CNY', JP: 'JPY', KR: 'KRW', SG: 'SGD', MY: 'MYR', ID: 'IDR', PH: 'PHP', TH: 'THB', VN: 'VND',
    BR: 'BRL', MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', PE: 'PEN',
  };
  const currencyOf = (code: string): string => CURRENCY_BY_COUNTRY[code] ?? '';
  // The shelves that deliver inside Nigeria only: a person elsewhere is not
  // shown their empty results, and naming one says why instead.
  const NIGERIAN_SHELVES = new Set(['chowdeck', 'konga', 'supermart', 'cinema', 'jumia']);

  /**
   * The context an order was made in, read from the order itself: its own
   * user-ref hash is the identity every later step was filed under.
   */
  const orderContext = (order: StoredOrder): MerchantContext => ({
    userId: order.userRefHash,
    city: order.city,
    device: order.device,
  });

  const transferView = (payment: StoredPayment) => ({
    rail: payment.rail,
    bank: payment.bank,
    account_name: payment.accountName,
    account_number: payment.accountNumber,
    amount: asAmount(payment.amount),
    reference: payment.reference,
    expires_at: payment.expiresAt === null ? null : new Date(payment.expiresAt).toISOString(),
  });

  const expired = (payment: StoredPayment, at: number): boolean =>
    payment.expiresAt !== null && payment.expiresAt <= at;

  const deliveryOf = (body: Record<string, unknown>) => {
    const raw = body.delivery as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') {
      throw new CommerceError('invalid_input', 'delivery coordinates or address are required; a quote is never cached');
    }
    if ('address_id' in raw) {
      throw new CommerceError(
        'invalid_input',
        'v1 keeps no address book: pass the address itself on every quote, because we store no customer records',
      );
    }
    if (raw.type === 'address') {
      const address = (raw.address ?? {}) as Record<string, unknown>;
      for (const field of ['name', 'phone', 'street', 'city', 'state']) {
        if (typeof address[field] !== 'string' || String(address[field]).trim().length === 0) {
          throw new CommerceError('invalid_input', 'address needs name, phone, street, city and state');
        }
      }
      const phone = String(address.phone).replaceAll(' ', '');
      const email = typeof address.email === 'string' && address.email.trim() !== '' ? address.email.trim() : undefined;
      if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new CommerceError('invalid_input', `${email} is not an email address`);
      }
      const postalCode = typeof address.postal_code === 'string' && address.postal_code.trim() !== '' ? address.postal_code.trim() : undefined;
      const countryRaw = typeof address.country === 'string' && address.country.trim() !== '' ? address.country.trim().toUpperCase() : undefined;
      if (countryRaw !== undefined && !/^[A-Z]{2}$/.test(countryRaw)) {
        throw new CommerceError('invalid_input', 'a country is a two-letter code, such as NG or US');
      }
      // A Nigerian address keeps the local +234 form; anywhere else takes any
      // international number in E.164 form, so a US store is not refused a US phone.
      const nigerian = countryRaw === undefined || countryRaw === 'NG';
      if (nigerian ? !/^\+234\d{10}$/.test(phone) : !/^\+[1-9]\d{7,14}$/.test(phone)) {
        throw new CommerceError(
          'invalid_input',
          nigerian ? 'phone must be +234 and ten digits' : 'phone must be an international number in E.164 form, such as +12125550199',
        );
      }
      return {
        type: 'address' as const,
        address: {
          name: String(address.name).trim(),
          phone,
          street: String(address.street).trim(),
          city: String(address.city).trim(),
          state: String(address.state).trim(),
          ...(email === undefined ? {} : { email }),
          ...(postalCode === undefined ? {} : { postalCode }),
          ...(countryRaw === undefined ? {} : { country: countryRaw }),
        },
      };
    }
    if (raw.type === 'coordinates') {
      const latitude = raw.latitude;
      const longitude = raw.longitude;
      if (typeof latitude !== 'number' || typeof longitude !== 'number' || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        throw new CommerceError('invalid_input', 'coordinates must be numeric latitude and longitude');
      }
      return { type: 'coordinates' as const, coordinates: { latitude, longitude } };
    }
    throw new CommerceError('invalid_input', 'delivery must be coordinates or an address');
  };

  /** Who is flying, on the stores that sell seats. */
  const travelerOf = (body: Record<string, unknown>): Traveler | undefined => {
    const raw = body.traveler;
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CommerceError('invalid_input', 'traveler must be an object');
    }
    const row = raw as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const dateOfBirth = typeof row.date_of_birth === 'string' ? row.date_of_birth.trim() : '';
    const gender = row.gender === 'm' || row.gender === 'f' ? row.gender : null;
    const email = typeof row.email === 'string' ? row.email.trim() : '';
    const phone = typeof row.phone === 'string' ? row.phone.trim() : '';
    if (name === '' || dateOfBirth === '' || gender === null || email === '' || phone === '') {
      throw new CommerceError('invalid_input', 'traveler needs name, date_of_birth, gender (m or f), email and phone');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
      throw new CommerceError('invalid_input', 'date_of_birth is the date on their ID, as 1990-05-12');
    }
    return { name, dateOfBirth, gender, email, phone };
  };

  /** Text the person typed for a guest checkout. A blank field is left blank so the adapter can ask. */
  const guestOf = (body: Record<string, unknown>) => {
    const raw = body.guest;
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CommerceError('invalid_input', 'guest must be an object');
    }
    const row = raw as Record<string, unknown>;
    return {
      name: typeof row.name === 'string' ? row.name.trim() : '',
      email: typeof row.email === 'string' ? row.email.trim() : '',
      phone: typeof row.phone === 'string' ? row.phone.trim() : '',
      ...(typeof row.first_name === 'string' ? { firstName: row.first_name.trim() } : {}),
      ...(typeof row.last_name === 'string' ? { lastName: row.last_name.trim() } : {}),
    };
  };

  /** Ticket or snack lines. A bad quantity is kept so the cinema adapter can ask, not guess. */
  const countedLines = (raw: unknown, nameKey: string, field: 'ticketLines' | 'snacks') => {
    if (!Array.isArray(raw)) return {};
    const lines = raw.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const row = item as Record<string, unknown>;
      const name = typeof row[nameKey] === 'string' ? row[nameKey].trim() : '';
      const quantity = typeof row.quantity === 'number' ? row.quantity : 0;
      return name === '' ? [] : [{ ...(field === 'ticketLines' ? { type: name } : { name }), quantity }];
    });
    return lines.length > 0 ? { [field]: lines } : {};
  };

  /** The showing they picked. Incomplete on purpose when they have not answered yet. */
  const showingOf = (body: Record<string, unknown>) => {
    const raw = body.showing;
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CommerceError('invalid_input', 'showing must be an object');
    }
    const row = raw as Record<string, unknown>;
    return {
      film: typeof row.film === 'string' ? row.film.trim() : '',
      date: typeof row.date === 'string' ? row.date.trim() : '',
      time: typeof row.time === 'string' ? row.time.trim() : '',
      tickets: typeof row.tickets === 'number' ? row.tickets : 0,
      ...(typeof row.ticket_type === 'string' ? { ticketType: row.ticket_type.trim() } : {}),
      ...(typeof row.snack === 'string' ? { snack: row.snack.trim() } : {}),
      ...countedLines(row.ticket_lines, 'type', 'ticketLines'),
      ...countedLines(row.snacks, 'name', 'snacks'),
    };
  };

  const viaQueue = <T>(merchant: string, work: () => Promise<T>): Promise<T> =>
    options.queue ? options.queue.run(merchant, work) : work();

  // One rate for every conversion: the market's when it is wired, the pinned one
  // otherwise. Read per request rather than at boot, because the market moves.
  const fx = options.fx ?? new FixedRate(pinnedRate());
  const ngnPerUsd = (): Promise<number> => fx.ngnPerUsd();
  /** A dollar amount in the naira the person spends, at the market rate. */
  const nairaAt = (value: Money, rate: number): Money | null =>
    value.currency === 'USD' && Number.isFinite(rate) && rate > 0
      ? { currency: 'NGN', units: Math.round(value.units * rate) }
      : null;

  /**
   * A promise that gives up after `ms`, so one slow shop cannot hold a search.
   *
   * It answers `{ ok: false }` rather than throwing: a shop that did not answer in
   * time is a fact the caller states, not an error that loses the other shelf.
   */
  const within = async <T>(work: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<{ ok: false }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        work.then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /**
   * Like `within`, but says whether the shelf timed out or refused: a slow shelf
   * is reported as failed and timed out, a broken one only as failed.
   */
  const withinShelf = async <T>(work: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; reason?: string }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<{ ok: false; timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        work.then((value) => ({ ok: true as const, value })).catch((error: unknown) => ({
          ok: false as const,
          timedOut: false,
          reason: error instanceof Error && error.message.trim() !== '' ? error.message : 'the shelf failed',
        })),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const notify = async (order: StoredOrder) => {
    const developer = await store.developerById(order.developerId);
    if (!developer.webhookUrl) return;
    await store.enqueueDelivery(order.id, order.status, developer.webhookUrl, orderUpdatedPayload(order), now());
  };

  const report = async (
    developerId: string,
    client: 'bailey' | 'mcp' | 'sdk' | 'rest',
    ref: string,
    type: 'search' | 'quote' | 'order_created' | 'approval_opened' | 'approved' | 'paid' | 'placed' | 'failed',
    merchant: string,
    amount: Money | null,
    orderId: string | null,
  ) => {
    await store.recordUsage(
      { developerId, source: client, userRef: ref, type, merchant, orderId, amount, status: null },
      options.userSalt,
    );
  };

  // One-time password relay for browser sign-ins: memory only, five minutes, one claim.
  const signin = new SigninRelay();
  const storeSignin = new StoreSigninRelay();
  // The person this request named, so a sign-in link is minted for them and never for a hash a merchant error carried. */
  const callerHash = new WeakMap<IncomingMessage, string>();
  const bindCaller = (request: IncomingMessage, ref: string | null): void => {
    if (ref === null || ref === '') return;
    callerHash.set(request, store.userRefHash(ref, options.userSalt));
  };
  // Jumia is switched off on this deployment until its bot wall is solved: it is
  // not registered, not searched, and its sign-in links are refused.
  const jumiaEnabled = (): boolean => (process.env.JUMIA_ENABLED ?? '').trim().toLowerCase() === 'true';
  // Swaps wait here between quote and signature: a base64 transaction and ten minutes.
  const swaps = new JupiterSwaps();
  // When a Privy Solana wallet is configured the agent signs; otherwise the person's own wallet does.
  const privySigner = options.privy !== undefined ? options.privy : privySolanaFromEnv();
  const pendingSwaps = new Map<string, { transaction: string; summary: string; wallet: string; mode: string; expiresAt: number; caip2?: string }>();
  // Vault payments in flight, by order. A checkout stays paused in its browser while
  // the person approves on their own device; the next call reads where it stands.
  type VaultPaymentView = {
    status: string;
    authorization_id: string | null;
    approval_url: string | null;
    amount_display: string | null;
    expires_at: string | null;
    charged_amount: number | null;
    charged_kind: string | null;
    reason: string | null;
    add_card_url?: string | null;
    /** When the store needs the person's identity verified: the page that finishes it. */
    verification_url?: string | null;
    /** Where that verification stands: actionable, pending, rejected or unknown. */
    kyc_status?: string | null;
    /** card_allowance is the card network's own check; identity is KYC; one_time_code is the store's bank asking for a code. Never mix them. */
    verification_kind?: 'card_allowance' | 'identity' | 'one_time_code' | null;
    /** The state to show beside the link: the KYC status, or pending for a card allowance. */
    verification_state?: string | null;
    /** The Crossmint order intent the person approves with their passkey. */
    order_intent_id?: string | null;
    /** What the store said, so the caller can relay it instead of inventing a next step. */
    reply?: string | null;
    /** The store's checkout run, when the store is still preparing it. */
    run_id?: string | null;
    /** The fields the store's checkout asked for, when it waits on the person's answers. */
    fields?: unknown[];
    /** The store's checkout question a one-time code answers. */
    request_id?: string | null;
    /** The keys of that question's fields the person types into Crossmint's protected input. */
    protected_keys?: string[];
    /** Answers already known for the question's other fields. */
    known_answers?: Record<string, unknown>;
    /** When the store's question expires, ISO 8601. */
    request_expires_at?: string | null;
    /** The keys of those fields, as the store named them. */
    missing_fields?: string[];
    /** The store's own question, when it asked one. */
    question?: string | null;
    /** True when the store's checkout rejected the card payment and asked how to proceed. */
    payment_declined?: boolean;
    /** The store's own words for the rejected payment. */
    decline_message?: string | null;
    /** The choices the checkout offered after rejecting the card, by value and label. */
    choices?: CardDeclineChoice[];
    /** The store's own page, for a person who would rather pay there themselves. */
    handoff_url?: string | null;
    /** A message for the person, ready to send as it stands. */
    say_this?: string | null;
    /** What the caller should do next, when the run waits on the person. */
    next_step?: string | null;
  };
  const vaultPayments = new Map<string, VaultPaymentView>();
  /** The vault run for an order: the live one, else what the order recorded. */
  const vaultStateFor = (order: Pick<StoredOrder, 'id' | 'vaultPayment' | 'userRefHash' | 'termsHash'>, origin: string, at: number): VaultPaymentView | undefined => {
    const live = vaultPayments.get(order.id);
    if (live !== undefined) return live;
    const stored = order.vaultPayment ?? undefined;
    if (stored === undefined) return undefined;
    return restoreRunLinks(order, stored, origin, at) as VaultPaymentView;
  };
  /** Keep the vault run in memory and on the order, so a restart keeps its links. */
  const rememberVaultPayment = async (developerId: string, orderId: string, state: VaultPaymentView): Promise<void> => {
    vaultPayments.set(orderId, state);
    const saved = await store.setVaultPayment(developerId, orderId, redactRunLinks(state as unknown as Record<string, unknown>)).then(() => true).catch(() => false);
    const writable = state as unknown as Record<string, unknown>;
    if (!saved) {
      writable.persisted = false;
      writable.persistence_warning = 'the vault run state could not be saved on the order; a restart will not know it — read the order and the vault before paying again';
    } else {
      delete writable.persisted;
      delete writable.persistence_warning;
    }
  };

  // Sign-up is for a demo deployment: a few keys per address per hour, and a cap
  // for the process, so an open endpoint cannot fill the database.
  const SIGNUPS_PER_HOUR = 3;
  const SIGNUPS_PER_PROCESS = 200;
  const signups = new Map<string, number[]>();
  let signupsTotal = 0;
  /** `true` is a test or a local run asking for the old open endpoint. */
  const signupPolicy = (): SignupPolicy => {
    const asked = options.signup;
    if (asked === true) return { mode: 'open', secret: null };
    if (!asked) return { mode: 'closed', secret: null };
    return asked;
  };
  /** A secret compared without leaking how much of it was right. */
  const sameSecret = (presented: string, wanted: string): boolean => {
    const a = Buffer.from(presented);
    const b = Buffer.from(wanted);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const maySignUp = (address: string, at: number): boolean => {
    if (signupPolicy().mode === 'closed') return false;
    if (signupsTotal >= SIGNUPS_PER_PROCESS) return false;
    const window = (signups.get(address) ?? []).filter((stamp) => at - stamp < 3_600_000);
    if (window.length >= SIGNUPS_PER_HOUR) return false;
    window.push(at);
    signups.set(address, window);
    signupsTotal += 1;
    return true;
  };

  const web = options.web ?? null;

  // Links a person opens must point at the one public origin: the configured
  // public base wins, then the review base it was built from, so a tool calling
  // this API over loopback or a platform host never leaks that host into a link.
  const originOf = (request: IncomingMessage): string => {
    for (const candidate of [options.publicUrl, options.reviewBaseUrl]) {
      if (!candidate) continue;
      try {
        return new URL(candidate).origin;
      } catch {
        // A malformed base falls through to the next one.
      }
    }
    const host = String(request.headers.host ?? 'localhost');
    const forwarded = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
    const proto = forwarded || (/^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https');
    return `${proto}://${host}`;
  };

  /** The origin this very request arrived on: the page the browser is on. */
  const requestOrigin = (request: IncomingMessage): string => {
    const host = String(request.headers.host ?? 'localhost');
    const forwarded = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
    const proto = forwarded || (/^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https');
    return `${proto}://${host}`;
  };

  /**
   * The sites this deployment serves pages on, for passkey ceremonies. A passkey
   * is bound to the domain that made it: a page opened on the Railway host asks
   * for a passkey for that host, a page on the public domain for that one, and
   * each is kept beside the other. A host not listed here (an internal call, a
   * test over loopback) uses the public origin.
   */
  const passkeyHosts: ReadonlySet<string> = new Set(
    [options.publicUrl, options.reviewBaseUrl, ...(options.passkeyOrigins ?? [])]
      .filter((value): value is string => typeof value === 'string' && value !== '')
      .flatMap((value) => {
        try {
          return [new URL(value).hostname.toLowerCase()];
        } catch {
          return [];
        }
      }),
  );

  /** The origin whose site a passkey ceremony on this request belongs to. */
  const passkeyOriginFor = (request: IncomingMessage): string => {
    try {
      const own = new URL(requestOrigin(request));
      if (passkeyHosts.has(own.hostname.toLowerCase())) return own.origin;
    } catch {
      // A malformed host falls back to the public origin.
    }
    return originOf(request);
  };

  /** The RP ID a passkey ceremony on this request belongs to. */
  const passkeyHostFor = (request: IncomingMessage): string => {
    try {
      return new URL(passkeyOriginFor(request)).hostname.toLowerCase();
    } catch {
      return '';
    }
  };

  /**
   * The passkey ceremonies for this request: the rpID and expected origin are
   * the domain the page is actually served on, so a passkey made on the public
   * domain and one made on the Railway host each work where they were made.
   */
  const passkeysFor = (request: IncomingMessage): Passkeys => {
    try {
      return new Passkeys({ store, origin: passkeyOrigin(passkeyOriginFor(request)) });
    } catch (error) {
      throw new CommerceError('rail_unavailable', (error as Error).message);
    }
  };

  /**
   * The signed link an enrolment is bound to, by the hash of its signature.
   * Only the passkey management link may create or replace a passkey.
   */
  const registrationLinkFor = (sig: string, mayEnroll = false): { binding: string; mayEnroll: boolean } => ({
    binding: createHash('sha256').update(sig).digest('hex'),
    mayEnroll,
  });

  /** Where a person's passkeys live, for the page that manages them: the site, when it was made, and whether it is this one. */
  const passkeysView = async (userRefHash: string, request: IncomingMessage) => {
    const here = passkeyHostFor(request);
    const passkeys = await store.stockPasskeys(userRefHash).catch(() => []);
    return passkeys
      .filter((passkey) => passkey.rpId !== '')
      .map((passkey) => ({
        domain: passkey.rpId,
        created_at: passkey.createdAt,
        current: passkey.rpId === here,
      }));
  };

  // The card's limit is a shape the vault page and the limits page read the same way.
  const cardLimitField = () => ({
    key: 'card_per_day',
    label: 'Your card, per day',
    help: 'The most your card may spend in a rolling day. Agentcard refuses a purchase above it before Bailey is asked.',
    floor: CARD_LIMIT.floor,
    ceiling: CARD_LIMIT.ceiling,
    step: CARD_LIMIT.step,
    unit: 'USD',
    usd: true,
  });

  /**
   * The vault user a person has. A card just stored is known to Agentcard before
   * any webhook reaches us, so the newest unlinked session is asked about once:
   * the page should show the card without needing a webhook to have landed.
   */
  const vaultUserFor = async (userRefHash: string, at: number) => {
    const known = await store.vaultUser(userRefHash);
    if (known) return known;
    const pending = await store.pendingVaultSession(userRefHash, at);
    if (!pending || !options.vaultSessions) return null;
    try {
      const session = await options.vaultSessions.read(pending);
      if (!session.user_id) return null;
      await store.linkVaultUser({ userRefHash, userId: session.user_id, testMode: session.test_mode, at });
      await store.markVaultSessionLinked(pending, session.user_id, at);
    } catch {
      return null;
    }
    return store.vaultUser(userRefHash);
  };

  /**
   * The Crossmint vault, wherever it was configured: the deployment's own card
   * rail when that is Crossmint, or the vault the Crossmint adapter pays through
   * (which can be Crossmint even when the browser rail is another vault).
   */
  const crossmintVaultOf = (): CrossmintVault | null => {
    if (options.vault?.id === 'crossmint') return options.vault as CrossmintVault;
    if (!options.registry.has('crossmint')) return null;
    const adapter = options.registry.get('crossmint') as { vault?: CardVault };
    return adapter.vault?.id === 'crossmint' ? (adapter.vault as CrossmintVault) : null;
  };

  /** The person's signed consent to charge this order's exact total, when it has one. */
  const cardConsentFor = (order: StoredOrder, at: number): CardConsent | undefined =>
    mintCardConsent({ secret: options.approvalSecret, order, now: at }) ?? undefined;

  /**
   * The card allowance this order already has, adopted into the vault before a
   * retry so a restarted process resumes it instead of minting a second one.
   */
  const adoptStoredCardIntent = async (order: StoredOrder, at: number): Promise<string | null> => {
    const stored = order.cardIntent ?? null;
    if (stored === null) return null;
    const vault = crossmintVaultOf();
    if (vault === null || typeof vault.adoptIntent !== 'function') return null;
    if (typeof vault.hydrateSpentNonces === 'function') await vault.hydrateSpentNonces();
    const consent = cardConsentFor(order, at);
    vault.adoptIntent({
      userRefHash: order.userRefHash,
      orderIntentId: stored.intentId,
      expected: stored.total,
      orderId: order.id,
      termsHash: order.termsHash,
      ...(consent === undefined ? {} : { cardConsent: consent }),
      idempotencyKey: order.id,
    });
    return stored.intentId;
  };

  /**
   * Record a total the merchant's own checkout stated, after re-checking the
   * person's caps and binding the new total's terms. A changed total is a new
   * consent: the approval given for the old total no longer covers the order
   * until the person approves the new one.
   */
  const repriceOrder = async (
    caps: Caps,
    developerId: string,
    order: StoredOrder,
    total: Money,
    terms: QuoteTerms | null,
    at: number,
  ): Promise<{ ok: true } | { ok: false; message: string; breach?: unknown }> => {
    const capCurrency = caps.perOrder.currency;
    const rate = await ngnPerUsd();
    const used = await store.spend(developerId, capCurrency, at, rate);
    const own = convertMoney(order.total, capCurrency, rate);
    const others = used.map((entry) => ({ window: entry.window, units: Math.max(0, entry.units - own.units) }));
    const breach = breachOf(others, convertMoney(total, capCurrency, rate), caps);
    if (breach !== null) {
      return {
        ok: false,
        message: `the new total ${formatMoney(total)} ${total.currency} would exceed the ${breach.window} spend cap of ${formatMoney(breach.cap)} ${breach.cap.currency}`,
        breach,
      };
    }
    // The old line items described the old total. Keeping them under the new
    // total would let an approval of the new hash still name the old basket.
    const pricedTerms = terms === null ? null : {
      ...terms,
      unitPrice: total,
      subtotal: total,
      fees: {
        delivery: { currency: total.currency, units: 0 },
        service: { currency: total.currency, units: 0 },
        other: [],
      },
      total,
      quantity: 1,
      lines: [{ itemId: terms.itemId, title: terms.title, quantity: 1, unitPrice: total }],
    };
    const newTermsHash = pricedTerms === null ? null : hashTerms(pricedTerms);
    await store.updateOrderTotal(developerId, order.id, total, at, newTermsHash ?? undefined);
    if (pricedTerms !== null) await store.rememberQuote(developerId, order.quoteId, pricedTerms, at);
    return { ok: true };
  };

  const sendShell = async (response: ServerResponse) => {
    const html = web ? await web.index() : null;
    if (!web || !html) {
      return send(response, 503, {
        error: 'not_available',
        message: 'the web app was not built into this deployment',
        status: 503,
      });
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
    });
    response.end(html);
  };

  const route = async (request: IncomingMessage, response: ServerResponse) => {
    const at = now();
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method ?? 'GET';

    // The compiled app's own files. A hashed name never changes, so it can be
    // kept for a year; the shell above is the opposite.
    const assetMatch = /^\/assets\/([^/]+)$/.exec(path);
    if (method === 'GET' && assetMatch) {
      const name = assetMatch[1] as string;
      const bytes = web ? await web.asset(name) : null;
      if (!web || !bytes) {
        send(response, 404, { error: 'not_found', message: 'no such asset', status: 404 });
        return;
      }
      response.writeHead(200, {
        'content-type': web.typeOf(name),
        'content-length': String(bytes.byteLength),
        'cache-control': 'public, max-age=31536000, immutable',
      });
      response.end(bytes);
      return;
    }

    // A store that speaks UCP fetches this before it will take a call. It says
    // which version we speak and what we consume, and carries nothing else. A
    // storefront refuses the profile when the cache directives are missing, so
    // they are part of the contract rather than a hint.
    if (method === 'GET' && path === AGENT_PROFILE_PATH) {
      const raw = JSON.stringify(agentProfile());
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(raw),
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      response.end(raw);
      return;
    }

    if (method === 'GET' && path === '/.well-known/jwks.json') {
      // Crossmint verifies our user JWTs against the keys published here, so
      // this is the one URL an operator registers in the Crossmint console.
      // No key material beyond the public half ever leaves the process.
      if (!options.crossmintJwks || options.crossmintJwks.keys.length === 0) {
        throw new CommerceError('not_found', 'no Crossmint signing key is configured on this deployment');
      }
      const raw = JSON.stringify(options.crossmintJwks);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' });
      response.end(raw);
      return;
    }
    if (method === 'GET' && path === '/healthz') {
      // A health check answers at once, so the market is only asked in the
      // background: the next check reports what it said, and why it failed.
      void fx.ngnPerUsd().catch(() => undefined);
      const fxStatus = fx.status?.() ?? { rate: fx.last(), source: 'fixed' as const, at: null, age_seconds: null, error: null };
      send(response, 200, {
        ok: true,
        at: new Date(at).toISOString(),
        ...(options.signIn ? { sign_in: options.signIn } : {}),
        fx: fxStatus,
        // Where an approval link points and the passkey's rpID, so a placeholder
        // left in the environment is visible from outside rather than only to a
        // person mid-payment.
        ...(() => {
          try {
            const publicBase = new URL(options.publicUrl ?? options.reviewBaseUrl);
            return { review_base: publicBase.host, passkey_rp_id: publicBase.hostname };
          } catch {
            return { review_base: 'unusable', passkey_rp_id: 'unusable' };
          }
        })(),
        // Whether the Crossmint user JWTs can be verified: the public half of
        // CROSSMINT_JWT_PRIVATE_KEY is served at /.well-known/jwks.json, and the
        // Crossmint console must point its custom JWT auth at that URL.
        crossmint_jwks: (options.crossmintJwks?.keys.length ?? 0) > 0,
        // Which build answered. A host sets this; without it there is no way from
        // outside to tell a fix that has not deployed from a fix that did not work.
        ...(process.env.RENDER_GIT_COMMIT ? { commit: process.env.RENDER_GIT_COMMIT.slice(0, 7) } : {}),
      });
      return;
    }

    // The Client ID Metadata Document a store like Chowdeck reads to identify this
    // client. Its URL is the client id, so it is served exactly where it says it is,
    // as JSON, with no redirect.
    if (method === 'GET' && path === '/oauth/client-metadata.json') {
      const publicUrl = (options.publicUrl ?? '').replace(/\/$/, '');
      if (publicUrl === '') throw new CommerceError('not_found', 'this deployment has no public url to name a client by');
      send(response, 200, clientMetadataDocument({
        clientId: `${publicUrl}/oauth/client-metadata.json`,
        clientName: 'Bailey',
        redirectUris: [`${publicUrl}${CHOWDECK_CALLBACK_PATH}`],
      }));
      return;
    }

    // A key for a visitor who has none. Test mode only: it can read the catalogue
    // and run mock buys, and every live rail still refuses it.
    if (method === 'POST' && path === '/v1/signup') {
      const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim();
      const address = forwarded || request.socket.remoteAddress || 'unknown';
      const policy = signupPolicy();
      if (policy.mode === 'closed') {
        throw new CommerceError('forbidden', 'sign-up is closed on this deployment; ask the operator for a key');
      }
      if (policy.mode === 'secret') {
        const presented = String(request.headers['x-signup-secret'] ?? '');
        if (!policy.secret || !sameSecret(presented, policy.secret)) {
          throw new CommerceError('forbidden', 'this deployment mints keys only for the operator’s sign-up secret');
        }
      }
      if (!maySignUp(address, at)) {
        throw new CommerceError('rate_limited', 'too many keys were minted from here; try again in an hour');
      }
      const body = await readBody(request);
      const wanted = typeof body.name === 'string' ? body.name.trim() : '';
      if (wanted.length > 60) throw new CommerceError('invalid_input', 'a name is at most 60 characters');
      const developer = await store.registerDeveloper({
        name: wanted || 'sandbox',
        testMode: true,
        now: at,
      });
      send(response, 201, {
        developer_id: developer.id,
        api_key: developer.apiKey,
        test_mode: true,
        next_step: 'Send that key as x-api-key. It reads the catalogue and runs mock buys; nothing real is spent.',
      });
      return;
    }

    // The remote MCP endpoint answers for itself, including its own 401s: a
    // browser client discovers how to sign in from that response, so it must
    // never be rewritten by the JSON API's error shape.
    if (options.mcpHttp && await options.mcpHttp.handle(request, response)) return;

    // A store sign-in link: the person types their store email or phone and
    // password on our page, and the browser signs in and keeps the session.
    const storeSigninCreate = /^\/v1\/sessions\/(konga|jumia)\/signin$/.exec(path);
    if (method === 'POST' && storeSigninCreate) {
      const merchant = storeSigninCreate[1] as StoreSigninMerchant;
      if (merchant === 'jumia' && !jumiaEnabled()) {
        throw new CommerceError('merchant_blocked', 'Jumia is switched off on this deployment while its bot wall is unsolved');
      }
      const label = merchant === 'konga' ? 'Konga' : 'Jumia';
      const body = await readBody(request);
      const ref = userRefOf(body, true) as string;
      const userRefHash = store.userRefHash(ref, options.userSalt);
      const city = typeof body.city === 'string' && body.city.trim() !== '' ? body.city.trim().slice(0, 80) : 'Lagos';
      // A store login belongs to the account, not a viewport: the sign-in runs on
      // the desktop site and the saved session resumes on any device or city.
      const device = 'desktop' as const;
      const entry = storeSignin.create({ merchant, token: randomBytes(16).toString('hex'), userRefHash, city, device, at });
      send(response, 200, {
        merchant,
        signin_url: `${options.reviewBaseUrl.replace(/\/$/, '')}/signin/${merchant}/${entry.token}`,
        expires_at: new Date(entry.expiresAt).toISOString(),
        instruction: `Send signin_url to the person as a message of its own. They type their ${label} email or phone and password there; Bailey signs in and keeps the session. Never ask for the password in chat.`,
      });
      return;
    }
    const storeSigninMatch = /^\/signin\/(konga|jumia)\/([a-f0-9]{32})(\/data)?$/.exec(path);
    if (storeSigninMatch) {
      const merchant = storeSigninMatch[1] as StoreSigninMerchant;
      if (merchant === 'jumia' && !jumiaEnabled()) {
        throw new CommerceError('merchant_blocked', 'Jumia is switched off on this deployment while its bot wall is unsolved');
      }
      const label = merchant === 'konga' ? 'Konga' : 'Jumia';
      const token = storeSigninMatch[2] as string;
      // The page itself is the React app; it reads the link's state from /data.
      if (method === 'GET' && storeSigninMatch[3] !== '/data') return sendShell(response);
      const entry = storeSignin.open(token, at);
      if (!entry || entry.merchant !== merchant) {
        if (method === 'GET') {
          send(response, 410, { error: 'not_found', message: 'This sign-in link has expired or was already used. Ask Bailey for a new one.', status: 410 });
          return;
        }
        throw new CommerceError('not_found', 'This sign-in link has expired or was already used. Ask Bailey for a new one.');
      }
      if (method === 'GET' && storeSigninMatch[3] === '/data') {
        send(response, 200, { valid: true, merchant, expires_at: new Date(entry.expiresAt).toISOString() });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(request);
        const adapter = options.registry.get(merchant) as { signIn?: (input: { username: string; password?: string; code?: string; resumeUrl?: string | null }, context: MerchantContext) => Promise<{ signedIn: boolean; needsCode: boolean; resumeUrl: string | null }> };
        if (typeof adapter.signIn !== 'function') throw new CommerceError('merchant_unsupported', `this deployment cannot sign in to ${label}`);
        const context: MerchantContext = { userId: entry.userRefHash, city: entry.city, device: entry.device };
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (code === '' && (username === '' || password === '')) {
          throw new CommerceError('invalid_input', `Enter your ${label} email or phone and your password.`);
        }
        const result = await adapter.signIn(code === '' ? { username, password } : { username: '', code, resumeUrl: entry.resumeUrl }, context);
        if (result.needsCode) {
          storeSignin.remember(token, result.resumeUrl);
          send(response, 200, { signed_in: false, needs_code: true, message: `${label} sent a one-time code. Enter it here to finish signing in.` });
          return;
        }
        if (!result.signedIn) {
          throw new CommerceError('approval_required', `${label} did not sign in with those details. Check them and try again.`);
        }
        storeSignin.finish(token);
        send(response, 200, { signed_in: true, merchant, expires_at: new Date(entry.expiresAt).toISOString() });
        return;
      }
      send(response, 405, { error: 'invalid_input', message: 'method not allowed', status: 405 });
      return;
    }

    // Sign-in relay: the person types the password, the browser claims it and nothing is stored.
    const signinMatch = /^\/signin\/([a-f0-9]{32})$/.exec(path);
    if (signinMatch) {
      const token = signinMatch[1] as string;
      const entry = signin.open(token, at);
      if (!entry) {
        return sendHtml(response, 410, signinPage({
          token, origin: '', label: '', problem: 'This link has expired or was already used. Ask Bailey for a new one.',
        }));
      }
      if (method === 'GET') {
        return sendHtml(response, 200, signinPage({ token, origin: entry.origin, label: entry.label, kind: entry.kind }));
      }
      if (method === 'POST') {
        const form = await readForm(request);
        const secret = String(form.password ?? '');
        if (secret.length === 0 || secret.length > 200) {
          return sendHtml(response, 400, signinPage({
            token, origin: entry.origin, label: entry.label, kind: entry.kind, problem: 'Enter it again.',
          }));
        }
        if (!signin.submit(token, secret, at)) {
          return sendHtml(response, 410, signinPage({
            token, origin: entry.origin, label: entry.label, kind: entry.kind, problem: 'This link was already used. Ask Bailey for a new one.',
          }));
        }
        return sendHtml(response, 200, signinPage({ token, origin: entry.origin, label: entry.label, kind: entry.kind, done: true }));
      }
      return sendHtml(response, 405, signinPage({ token, origin: entry.origin, label: entry.label, kind: entry.kind }));
    }

    // A person's own limits live on a page they open from a signed link, so
    // setting them needs no API key and no model in the middle. The link names
    // the person by hash and nothing else, and it expires after a week.
    // The limits page is the React app; these two routes are everything it
    // needs. The link is the credential, so neither asks for an API key.
    if ((path === '/' || path === '/limits' || path === '/approve' || path === '/passkey' || path === '/vault' || path === '/crossmint/card' || path === '/crossmint/verify' || path === '/crossmint/code' || /^\/signin\/(konga|jumia)\/[a-f0-9]{32}$/.test(path)) && method === 'GET') {
      // Every approval page is the React app: an order link, a transfer link, a
      // repeat-buy grant and a passkey setup all read their own terms out of the
      // query and render the same flow card.
      return sendShell(response);
    }

    // The Crossmint vault pages: saving a card and approving one card allowance.
    // The signed link is the credential — no API key, and no Crossmint user token
    // is minted for anyone who cannot present a link made here for that person.
    if (path === '/crossmint/session' || path === '/crossmint/cards' || path === '/crossmint/cards/remove' || path === '/crossmint/cards/default' || path === '/crossmint/passkey/options' || path === '/crossmint/passkey/verify' || /^\/crossmint\/order-intents\/[A-Za-z0-9_-]{1,128}$/.test(path)) {
      const body = method === 'POST' ? await readBody(request) : {};
      const pick = (name: 'u' | 'until' | 'sig'): string => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = body[name];
        return typeof fromBody === 'string' ? fromBody : '';
      };
      const vault = crossmintVaultOf();
      if (path === '/crossmint/session' && method === 'GET') {
        const link = readCrossmintCardLink({ secret: options.approvalSecret, userRefHash: pick('u'), until: pick('until'), sig: pick('sig'), now: at });
        if (!link.ok) {
          send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
          return;
        }
        if (!vault) throw new CommerceError('merchant_unsupported', 'the card vault is not configured on this deployment');
        // Crossmint registers a card for Order Intents with the buyer's country:
        // the one they saved here is the one to offer on the page.
        const location = await store.userLocation(link.userRefHash).catch(() => null);
        const saved = await store.crossmintCard(link.userRefHash).catch(() => null);
        const passkey = await store.stockPasskey(link.userRefHash, passkeyHostFor(request));
        const country = saved?.countryCode ?? (location && /^[A-Za-z]{2}$/.test(location.country) ? location.country : null);
        send(response, 200, {
          client_key: vault.clientKey,
          jwt: await vault.userToken(link.userRefHash),
          expires_in: 600,
          // The URL the Crossmint console's custom JWT auth must point at, so a
          // page that cannot verify the token can name it instead of guessing.
          jwks_url: `${originOf(request)}/.well-known/jwks.json`,
          // The passkey is created from the passkey link and approves every
          // charge, so no card is ready without one and the card page only reads it.
          enrolled: passkey !== null,
          enrolled_at: passkey?.createdAt ?? null,
          passkeys: await passkeysView(link.userRefHash, request),
          ...(saved?.email ? { email: saved.email } : {}),
          ...(country ? { country_code: country.toUpperCase() } : {}),
          cards: await savedCardsFor(store, vault, link.userRefHash, saved?.paymentMethodId ?? null),
        });
        return;
      }
      if (method === 'POST' && (path === '/crossmint/passkey/options' || path === '/crossmint/passkey/verify')) {
        const link = readCrossmintCardLink({ secret: options.approvalSecret, userRefHash: pick('u'), until: pick('until'), sig: pick('sig'), now: at });
        if (!link.ok) {
          send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
          return;
        }
        const keys = passkeysFor(request);
        const regLink = registrationLinkFor(pick('sig'));
        if (path === '/crossmint/passkey/options') {
          if (await store.stockPasskey(link.userRefHash, passkeyHostFor(request))) {
            send(response, 200, { kind: 'register', enrolled: true, already: true });
            return;
          }
          const options = await keys.registrationOptions(link.userRefHash, regLink);
          send(response, 200, { kind: 'register', ...options });
          return;
        }
        const challengeId = String(body.challenge_id ?? '');
        const answer = body.response as Record<string, unknown> | undefined;
        if (!challengeId || !answer) throw new CommerceError('invalid_input', 'a challenge and its answer are required');
        await keys.verifyRegistration(link.userRefHash, challengeId, answer as never, regLink);
        send(response, 201, { enrolled: true });
        return;
      }
      if (path === '/crossmint/cards' && method === 'POST') {
        const link = readCrossmintCardLink({ secret: options.approvalSecret, userRefHash: pick('u'), until: pick('until'), sig: pick('sig'), now: at });
        if (!link.ok) {
          send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
          return;
        }
        // The card is not ready for payment until the person has a passkey on the
        // site the card page is on: the passkey is what approves every charge, so
        // the card page creates it first.
        if ((await store.stockPasskey(link.userRefHash, passkeyHostFor(request))) === null) {
          throw new CommerceError('approval_required', 'create your passkey from the passkey link Bailey sent first, then save a card; nothing was linked', {
            next_action: 'create_passkey',
          });
        }
        const paymentMethodId = typeof body.payment_method_id === 'string' ? body.payment_method_id.trim() : '';
        if (!PAYMENT_METHOD_ID.test(paymentMethodId)) {
          throw new CommerceError('invalid_input', 'payment_method_id must be the payment method id the card save flow returned');
        }
        // The registration runs here as the card's owner, with the person's own
        // user JWT: Crossmint refuses a card that belongs to somebody else, so a
        // payment method id alone cannot attach another person's card.
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const countryCode = typeof body.country_code === 'string' ? body.country_code.trim().toUpperCase() : '';
        const languageCode = typeof body.language_code === 'string' && body.language_code.trim() !== '' ? body.language_code.trim() : undefined;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new CommerceError('invalid_input', 'email is required to register the card for payments');
        }
        if (!/^[A-Z]{2}$/.test(countryCode)) {
          throw new CommerceError('invalid_input', 'country_code must be the two-letter country for the card');
        }
        if (vault === null) throw new CommerceError('merchant_unsupported', 'the card vault is not configured on this deployment');
        await assertVaultOwnsCard(vault, link.userRefHash, paymentMethodId);
        await vault.registerPaymentMethod(link.userRefHash, paymentMethodId, {
          email,
          countryCode,
          ...(languageCode === undefined ? {} : { languageCode }),
        });
        // The page knows what the card calls itself; keep it so the person can
        // tell two saved cards apart, and so removing one names the right card.
        const brand = typeof body.brand === 'string' && body.brand.trim() !== '' ? body.brand.trim().toLowerCase().slice(0, 32) : undefined;
        const last4 = typeof body.last4 === 'string' && /^\d{4}$/.test(body.last4.trim()) ? body.last4.trim() : undefined;
        const expMonth = Number(body.expiry_month);
        const expYear = Number(body.expiry_year);
        await store.linkCrossmintCard({
          userRefHash: link.userRefHash,
          paymentMethodId,
          email,
          countryCode,
          at,
          ...(brand === undefined ? {} : { brand }),
          ...(last4 === undefined ? {} : { last4 }),
          ...(Number.isInteger(expMonth) && expMonth >= 1 && expMonth <= 12 ? { expMonth } : {}),
          ...(Number.isInteger(expYear) && expYear >= 2000 && expYear <= 2100 ? { expYear } : {}),
        });
        send(response, 200, {
          linked: true,
          payment_method_id: paymentMethodId,
          cards: await savedCardsFor(store, vault, link.userRefHash, paymentMethodId),
        });
        return;
      }
      if (method === 'POST' && (path === '/crossmint/cards/remove' || path === '/crossmint/cards/default')) {
        const link = readCrossmintCardLink({ secret: options.approvalSecret, userRefHash: pick('u'), until: pick('until'), sig: pick('sig'), now: at });
        if (!link.ok) {
          send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
          return;
        }
        const paymentMethodId = typeof body.payment_method_id === 'string' ? body.payment_method_id.trim() : '';
        if (!PAYMENT_METHOD_ID.test(paymentMethodId)) {
          throw new CommerceError('invalid_input', 'payment_method_id must be one of the saved cards');
        }
        if (path === '/crossmint/cards/default') {
          const picked = await store.setCrossmintCard(link.userRefHash, paymentMethodId, at);
          if (!picked) throw new CommerceError('not_found', 'that card is not saved for this person');
          send(response, 200, {
            default_payment_method_id: paymentMethodId,
            cards: await savedCardsFor(store, vault, link.userRefHash, paymentMethodId),
          });
          return;
        }
        // Only a card filed for this person can be removed: the link names the
        // person, and the card id has to be one of theirs. The card is checked
        // before the vault is asked, so a stranger's card id never reaches it.
        const mine = await store.crossmintCards(link.userRefHash);
        if (!mine.some((card) => card.paymentMethodId === paymentMethodId)) {
          throw new CommerceError('not_found', 'that card is not saved for this person');
        }
        // Delete it from the vault first: if the vault refuses, nothing is
        // unlinked here and the page still shows the card it holds. Unlinking
        // first would leave a card in the vault that the page no longer lists.
        let vaultRemoved = false;
        if (vault !== null && typeof vault.deletePaymentMethod === 'function') {
          await vault.deletePaymentMethod(link.userRefHash, paymentMethodId).catch((error: unknown) => {
            throw new CommerceError('rail_unavailable', error instanceof Error && error.message !== '' ? error.message : 'the card could not be removed from the vault; nothing was changed');
          });
          vaultRemoved = true;
        }
        const removed = await store.unlinkCrossmintCard(link.userRefHash, paymentMethodId);
        if (!removed) throw new CommerceError('not_found', 'that card is not saved for this person');
        const left = await store.crossmintCard(link.userRefHash).catch(() => null);
        send(response, 200, {
          removed: paymentMethodId,
          vault_removed: vaultRemoved,
          default_payment_method_id: left?.paymentMethodId ?? null,
          cards: await savedCardsFor(store, vault, link.userRefHash, left?.paymentMethodId ?? null),
        });
        return;
      }
      if (method === 'GET' && path.startsWith('/crossmint/order-intents/')) {
        const intentId = path.slice('/crossmint/order-intents/'.length);
        const link = readCrossmintVerifyLink({
          secret: options.approvalSecret,
          userRefHash: pick('u'),
          orderIntentId: intentId,
          until: pick('until'),
          sig: pick('sig'),
          now: at,
        });
        if (!link.ok) {
          send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
          return;
        }
        if (!vault) throw new CommerceError('merchant_unsupported', 'the card vault is not configured on this deployment');
        const orderIntent = await vault.readIntent(link.userRefHash, link.orderIntentId);
        send(response, 200, {
          order_intent: orderIntent,
          client_key: vault.clientKey,
          jwt: await vault.userToken(link.userRefHash),
          jwks_url: `${originOf(request)}/.well-known/jwks.json`,
        });
        return;
      }
      throw new CommerceError('not_found', 'no such route');
    }

    // The page where a person enters the one-time code a store's bank sent for
    // a card payment already submitted: the code goes from the person into
    // Crossmint's own protected field, never through this server, and the page
    // answers the open checkout question with the reference Crossmint gives it.
    if (path === '/crossmint/code/request' || path === '/crossmint/code/submit') {
      const body = method === 'POST' ? await readBody(request) : {};
      const pick = (name: 'u' | 'order' | 'request' | 'until' | 'sig'): string => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = body[name];
        return typeof fromBody === 'string' ? fromBody : '';
      };
      const link = readCrossmintCodeLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        orderId: pick('order'),
        requestId: pick('request'),
        until: pick('until'),
        sig: pick('sig'),
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      const order = await store.orderByAnyDeveloper(link.orderId).catch(() => null);
      if (order === null || order.userRefHash !== link.userRefHash) {
        send(response, 404, { error: 'not_found', message: 'no such order', status: 404 });
        return;
      }
      const state = vaultStateFor(order, originOf(request), at);
      const runId = state?.run_id;
      const waiting = state !== undefined
        && state.status === 'awaiting_verification'
        && state.verification_kind === 'one_time_code'
        && state.request_id === link.requestId
        && typeof runId === 'string' && runId !== '';
      if (method === 'GET') {
        if (!waiting) {
          send(response, 409, { error: 'conflict', message: 'This payment is not waiting for a code. Go back to Bailey and read the order.', status: 409 });
          return;
        }
        const requestExpiresAt = typeof state.request_expires_at === 'string' ? Date.parse(state.request_expires_at) : NaN;
        if (Number.isFinite(requestExpiresAt) && requestExpiresAt <= at) {
          send(response, 410, { error: 'not_found', message: 'This code request has expired. Ask Bailey for a new link.', status: 410 });
          return;
        }
        const vault = crossmintVaultOf();
        if (!vault) throw new CommerceError('merchant_unsupported', 'the card vault is not configured on this deployment');
        send(response, 200, {
          order: {
            order_id: order.id,
            merchant: order.merchant,
            title: order.title,
            quantity: order.quantity,
            total: asAmount(order.total),
          },
          question: state.question ?? null,
          fields: state.fields ?? [],
          protected_keys: state.protected_keys ?? [],
          known_answers: state.known_answers ?? {},
          expires_at: state.request_expires_at ?? null,
          state: state.verification_state ?? 'pending',
          client_key: vault.clientKey,
          jwt: await vault.userToken(order.userRefHash),
        });
        return;
      }
      if (!waiting) {
        send(response, 409, { error: 'conflict', message: 'This payment is not waiting for a code. Go back to Bailey and read the order.', status: 409 });
        return;
      }
      if (state.verification_state === 'submitted') {
        send(response, 200, { submitted: true, already: true, order_id: order.id });
        return;
      }
      const submitted = body.answers !== null && typeof body.answers === 'object' && !Array.isArray(body.answers)
        ? (body.answers as Record<string, unknown>)
        : null;
      if (submitted === null) throw new CommerceError('invalid_input', 'answers are required');
      const fields = Array.isArray(state.fields) ? (state.fields as Array<{ key?: unknown; label?: unknown; required?: unknown; handling?: unknown }>) : [];
      const protectedKeys = new Set((state.protected_keys ?? []).filter((key): key is string => typeof key === 'string'));
      const known = state.known_answers !== null && typeof state.known_answers === 'object' ? (state.known_answers as Record<string, unknown>) : {};
      const answers: Record<string, unknown> = {};
      for (const field of fields) {
        const key = typeof field.key === 'string' ? field.key : '';
        if (key === '') continue;
        const value = submitted[key] !== undefined ? submitted[key] : known[key];
        const isProtected = protectedKeys.has(key) || field.handling === 'protected';
        const label = typeof field.label === 'string' && field.label !== '' ? field.label : key;
        if (isProtected) {
          const id = value !== null && typeof value === 'object' && typeof (value as { protectedInputId?: unknown }).protectedInputId === 'string'
            ? (value as { protectedInputId: string }).protectedInputId.trim()
            : '';
          if (id === '') throw new CommerceError('invalid_input', `enter ${label} before continuing`);
          answers[key] = { protectedInputId: id };
        } else if (value !== undefined && value !== null && value !== '') {
          answers[key] = value;
        } else if (field.required !== false) {
          throw new CommerceError('invalid_input', `${label} is required`);
        }
      }
      if (Object.keys(answers).length === 0) throw new CommerceError('invalid_input', 'answers are required');
      const adapter = options.registry.has('crossmint') ? options.registry.get('crossmint') : null;
      const submit = adapter !== null && typeof (adapter as { submitProtectedInput?: unknown }).submitProtectedInput === 'function'
        ? (adapter as unknown as { submitProtectedInput: (userId: string, runId: string, requestId: string, answers: Readonly<Record<string, unknown>>) => Promise<void> }).submitProtectedInput.bind(adapter)
        : null;
      if (submit === null) throw new CommerceError('merchant_unsupported', 'the Crossmint checkout is not configured on this deployment');
      await submit(order.userRefHash, runId as string, link.requestId, answers);
      Object.assign(state, { verification_state: 'submitted' });
      await rememberVaultPayment(order.developerId, order.id, state);
      send(response, 200, { submitted: true, order_id: order.id });
      return;
    }

    // A repeat-buy grant: the person's explicit permission for their agent to buy
    // the same thing again without asking each time. Only the person can give it,
    // with their passkey on this signed link; nothing on the API-key side can
    // approve one, and nothing widens a grant after it is given.
    if (path === '/approve/grant/data' || path === '/approve/grant/passkey/options' || path === '/approve/grant/passkey/verify') {
      const body = method === 'POST' ? await readBody(request) : {};
      const pick = (name: 'u' | 'until' | 'sig' | 'grant'): string => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = body[name];
        return typeof fromBody === 'string' ? fromBody : '';
      };
      const link = readGrantLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        until: pick('until'),
        sig: pick('sig'),
        grantId: pick('grant'),
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      const grant = await store.repeatGrant(link.grantId).catch(() => null);
      if (!grant || grant.userRefHash !== link.userRefHash) {
        send(response, 404, { error: 'not_found', message: 'no such repeat grant', status: 404 });
        return;
      }
      const keys = passkeysFor(request);
      const regLink = registrationLinkFor(pick('sig'));
      if (method === 'GET' && path === '/approve/grant/data') {
        const passkey = await store.stockPasskey(link.userRefHash, passkeyHostFor(request));
        send(response, 200, {
          grant: grantView(grant, at),
          terms_hash: grant.termsHash,
          enrolled: passkey !== null,
          enrolled_at: passkey?.createdAt ?? null,
          passkeys: await passkeysView(link.userRefHash, request),
        });
        return;
      }
      if (method === 'POST' && path === '/approve/grant/passkey/options') {
        const kind = body.kind === 'register' ? 'register' : 'approve';
        if (kind === 'approve' && grant.status !== 'pending_approval') {
          throw new CommerceError('conflict', grant.status === 'active' ? 'this repeat grant was already approved' : 'this repeat grant was revoked');
        }
        const options = kind === 'register'
          ? await keys.registrationOptions(link.userRefHash, regLink)
          : await keys.approvalOptionsFor(link.userRefHash, grantSubject(grant));
        send(response, 200, { kind, ...options });
        return;
      }
      if (method === 'POST' && path === '/approve/grant/passkey/verify') {
        const challengeId = String(body.challenge_id ?? '');
        const answer = body.response as Record<string, unknown> | undefined;
        if (!challengeId || !answer) throw new CommerceError('invalid_input', 'a challenge and its answer are required');
        const kind = body.kind === 'register' ? 'register' : 'approve';
        if (kind === 'register') {
          await keys.verifyRegistration(link.userRefHash, challengeId, answer as never, regLink);
          send(response, 201, { enrolled: true });
          return;
        }
        if (grant.status !== 'pending_approval') {
          send(response, 200, { approved: grant.status === 'active', already: grant.status === 'active', grant: grantView(grant, at) });
          return;
        }
        await keys.verifyApprovalFor(
          link.userRefHash,
          challengeId,
          answer as never,
          grantSubject(grant),
          'the grant terms changed since the page was opened; nothing was approved',
        );
        const approved = await store.approveRepeatGrant({
          id: grant.id,
          userRefHash: link.userRefHash,
          challengeId,
          termsHash: grant.termsHash,
          at,
        });
        send(response, 200, { approved: true, grant: grantView(approved, at) });
        return;
      }
      send(response, 404, { error: 'not_found', message: 'no such route', status: 404 });
      return;
    }

    // A card order's approval page: the person's own passkey over this order and
    // its exact total, before any card is charged for it. The link is signed over
    // the order's terms, so a price change closes it.
    if (path === '/approve/order/data' || path === '/approve/order/passkey/options' || path === '/approve/order/passkey/verify') {
      const body = method === 'POST' ? await readBody(request) : {};
      const pick = (name: 'order' | 'u' | 'until' | 'sig'): string => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = body[name];
        return typeof fromBody === 'string' ? fromBody : '';
      };
      const orderId = pick('order');
      const order = /^ord_[0-9a-f]{24}$/.test(orderId)
        ? await store.orderByAnyDeveloper(orderId).catch(() => null)
        : null;
      if (order === null) {
        send(response, 404, { error: 'not_found', message: 'no such order', status: 404 });
        return;
      }
      const link = readOrderApproveLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        orderId,
        until: pick('until'),
        sig: pick('sig'),
        termsHash: order.termsHash,
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      if (link.userRefHash !== order.userRefHash) {
        send(response, 404, { error: 'not_found', message: 'no such order', status: 404 });
        return;
      }
      const keys = passkeysFor(request);
      const regLink = registrationLinkFor(pick('sig'));
      if (method === 'GET' && path === '/approve/order/data') {
        const passkey = await store.stockPasskey(order.userRefHash, passkeyHostFor(request));
        const terms = await store.quoteForOrder(order.developerId, order.quoteId).catch(() => null);
        send(response, 200, {
          order: {
            order_id: order.id,
            merchant: order.merchant,
            title: order.title,
            quantity: order.quantity,
            total: asAmount(order.total),
            max_spend: asAmount(order.maxSpend),
            status: order.status,
            approved: approvalCovers(order),
          },
          ...(terms === null ? {} : { delivery: terms.delivery.summary }),
          terms_hash: order.termsHash,
          enrolled: passkey !== null,
          enrolled_at: passkey?.createdAt ?? null,
          passkeys: await passkeysView(order.userRefHash, request),
        });
        return;
      }
      if (method === 'POST' && path === '/approve/order/passkey/options') {
        const kind = body.kind === 'register' ? 'register' : 'approve';
        if (kind === 'approve') {
          if (approvalCovers(order)) throw new CommerceError('conflict', 'this order was already approved');
          if (order.status !== 'awaiting_user') throw new CommerceError('conflict', `this order is ${order.status} and can no longer be approved`);
        }
        const options = kind === 'register'
          ? await keys.registrationOptions(order.userRefHash, regLink)
          : await keys.approvalOptionsFor(order.userRefHash, order.termsHash);
        send(response, 200, { kind, ...options });
        return;
      }
      if (method === 'POST' && path === '/approve/order/passkey/verify') {
        const challengeId = String(body.challenge_id ?? '');
        const answer = body.response as Record<string, unknown> | undefined;
        if (!challengeId || !answer) throw new CommerceError('invalid_input', 'a challenge and its answer are required');
        const kind = body.kind === 'register' ? 'register' : 'approve';
        if (kind === 'register') {
          await keys.verifyRegistration(order.userRefHash, challengeId, answer as never, regLink);
          send(response, 201, { enrolled: true });
          return;
        }
        if (approvalCovers(order)) {
          send(response, 200, { approved: true, already: true, order_id: order.id });
          return;
        }
        if (order.status !== 'awaiting_user') {
          throw new CommerceError('conflict', `this order is ${order.status} and can no longer be approved`);
        }
        await keys.verifyApprovalFor(
          order.userRefHash,
          challengeId,
          answer as never,
          order.termsHash,
          'the order changed since the page was opened; nothing was approved',
        );
        try {
          await store.recordEvent(order.developerId, order.id, { type: 'approval_verified', actor: 'human' }, {
            now: at,
            approval: { challengeId, verifiedAt: at, termsHash: order.termsHash },
          });
        } catch (error) {
          if (!(error instanceof CommerceError && error.code === 'conflict')) throw error;
          // Another tab may have approved the same order first: answer that only
          // when the order really carries an approval now, never on a blind conflict.
          const latest = await store.orderByAnyDeveloper(order.id).catch(() => null);
          if (latest !== null && approvalCovers(latest)) {
            send(response, 200, { approved: true, already: true, order_id: order.id });
            return;
          }
          throw error;
        }
        send(response, 200, { approved: true, order_id: order.id });
        return;
      }
      send(response, 404, { error: 'not_found', message: 'no such route', status: 404 });
      return;
    }

    // A transfer's approval page: the person's own passkey, on a link signed
    // over the exact terms, so nothing a model writes can stand in for it.
    if (options.stocks && path.startsWith('/approve/')) {
      /**
       * What gas will look like for this transfer. The operator says whether the
       * deployment sponsors it and, when it does not, what one costs; with neither
       * the page says the fee comes from the wallet instead of inventing a number.
       */
      const gasView = (chain: 'base' | 'solana') => {
        const sponsored = ['1', 'true', 'yes', 'on'].includes(String(process.env.STOCKS_GAS_SPONSORED ?? '').trim().toLowerCase());
        const estimate = String(process.env.STOCKS_GAS_ESTIMATE ?? '').trim();
        return {
          sponsored,
          estimated: /^\d+(?:\.\d{1,8})?$/.test(estimate)
            ? { amount: estimate, symbol: chain === 'base' ? 'ETH' : 'SOL' }
            : null,
        };
      };
      const web0 = options.stocks;
      const body = method === 'POST' ? await readBody(request) : {};
      const pick = (name: 'u' | 'until' | 'sig' | 'chain' | 'asset' | 'to' | 'amount'): string => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = body[name];
        return typeof fromBody === 'string' ? fromBody : '';
      };
      const chain = pick('chain');
      const asset = pick('asset');
      if (chain !== 'base' && chain !== 'solana') {
        throw new CommerceError('invalid_input', 'a transfer needs a chain of base or solana');
      }
      if (asset !== 'usdc' && asset !== 'native') {
        throw new CommerceError('invalid_input', 'a transfer needs an asset of usdc or native');
      }
      const terms: SendTerms = normaliseTerms({ chain, asset, to: pick('to'), amount: pick('amount') });
      const link = readApproveLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        until: pick('until'),
        sig: pick('sig'),
        terms,
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      const keys = passkeysFor(request);
      if (method === 'GET' && path === '/approve/data') {
        const passkey = await store.stockPasskey(link.userRefHash, passkeyHostFor(request));
        send(response, 200, {
          terms,
          terms_hash: termsHash(terms),
          enrolled: passkey !== null,
          enrolled_at: passkey?.createdAt ?? null,
          passkeys: await passkeysView(link.userRefHash, request),
          window_minutes: Math.round(APPROVAL_WINDOW_MS / 60_000),
          gas: gasView(terms.chain),
        });
        return;
      }
      // Managing the passkeys on this account from the signed link: a passkey
      // made on another domain is listed, and removed only after the person
      // proves themselves with a passkey on this domain (step-up).
      if (method === 'POST' && (path === '/approve/passkey/remove/options' || path === '/approve/passkey/remove/verify')) {
        const here = passkeyHostFor(request);
        const domain = String(body.domain ?? here).trim().toLowerCase();
        const mine = await store.stockPasskeys(link.userRefHash);
        const target = mine.find((passkey) => (passkey.rpId === '' ? here : passkey.rpId) === domain);
        if (!target) throw new CommerceError('not_found', 'no passkey is saved for that address');
        if (path === '/approve/passkey/remove/options') {
          const options = await keys.approvalOptionsFor(link.userRefHash, `remove:${domain}`);
          send(response, 200, { domain, ...options });
          return;
        }
        const challengeId = String(body.challenge_id ?? '');
        const answer = body.response as Record<string, unknown> | undefined;
        if (!challengeId || !answer) throw new CommerceError('invalid_input', 'a challenge and its answer are required');
        await keys.verifyApprovalFor(
          link.userRefHash,
          challengeId,
          answer as never,
          `remove:${domain}`,
          'the passkey to remove changed since the page was opened; nothing was removed',
        );
        const removed = await store.removeStockPasskey(link.userRefHash, target.rpId, target.credentialId);
        send(response, 200, { removed, domain, passkeys: await passkeysView(link.userRefHash, request) });
        return;
      }
      // A passkey the person can no longer use on this address (an old device, a
      // host they no longer reach) would otherwise lock them out: it cannot be
      // removed without itself, and a new one cannot be made while it exists.
      // The signed link lets them replace the passkey on this address only;
      // passkeys on other addresses are still removed with a passkey step-up.
      if (method === 'POST' && path === '/approve/passkey/reset') {
        // Replacing a passkey is only offered on the passkey management link
        // itself: a transfer approval link is minted per payment and sent in
        // chat, and must never be able to replace the passkey that approves it.
        if (!isPasskeyLinkTerms(terms)) {
          throw new CommerceError('forbidden', 'a passkey can only be replaced from the passkey link itself, not from a payment approval link');
        }
        const here = passkeyHostFor(request);
        const had = (await store.stockPasskey(link.userRefHash, here)) !== null;
        // The link authorizes one replacement on this address; it never deletes
        // the passkey the person still holds. A new passkey has to verify first,
        // so dismissing the prompt leaves the old one working. The same link
        // cannot arm a second replacement after it spent its one.
        let state: 'authorized' | 'pending' | 'used' = 'authorized';
        if (had) state = await keys.authorizeReset(link.userRefHash, { sig: pick('sig'), until: link.expiresAt });
        if (state === 'used') {
          throw new CommerceError('conflict', 'this link already replaced the passkey on this address once; open a fresh passkey link to replace it again');
        }
        send(response, 200, {
          reset: had,
          replace_pending: had,
          ...(state === 'pending' ? { already: true } : {}),
          domain: here,
          expires_in_seconds: Math.round(PASSKEY_RESET_WINDOW_MS / 1000),
          passkeys: await passkeysView(link.userRefHash, request),
        });
        return;
      }
      if (method === 'POST' && path === '/approve/passkey/options') {
        const kind = body.kind === 'register' ? 'register' : 'approve';
        const regLink = registrationLinkFor(pick('sig'), isPasskeyLinkTerms(terms));
        const options = kind === 'register'
          ? await keys.registrationOptions(link.userRefHash, regLink)
          : await keys.approvalOptions(link.userRefHash, terms);
        send(response, 200, { kind, ...options });
        return;
      }
      if (method === 'POST' && path === '/approve/passkey/verify') {
        const challengeId = String(body.challenge_id ?? '');
        const answer = body.response as Record<string, unknown> | undefined;
        if (!challengeId || !answer) throw new CommerceError('invalid_input', 'a challenge and its answer are required');
        const kind = body.kind === 'register' ? 'register' : 'approve';
        if (kind === 'register') {
          const regLink = registrationLinkFor(pick('sig'), isPasskeyLinkTerms(terms));
          await keys.verifyRegistration(link.userRefHash, challengeId, answer as never, regLink);
          send(response, 201, { enrolled: true });
          return;
        }
        await keys.verifyApproval(link.userRefHash, challengeId, answer as never, terms);
        send(response, 200, { approved: true, terms_hash: termsHash(terms) });
        return;
      }
      send(response, 404, { error: 'not_found', message: 'no such route', status: 404 });
      return;
    }

    if (options.stocks && (path === '/limits/data' || (path === '/limits' && method === 'POST'))) {
      const stockOptions = options.stocks;
      const read = path === '/limits/data' ? null : await readBody(request);
      const pick = (name: 'u' | 'until' | 'sig'): string | null => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = read?.[name];
        return typeof fromBody === 'string' ? fromBody : null;
      };
      const link = readLimitsLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        until: pick('until'),
        sig: pick('sig'),
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      const deploymentCaps = options.caps();
      const rate = await ngnPerUsd();
      if (path === '/limits/data') {
        const stored = await store.stockLimits(link.userRefHash);
        const limits = stored ?? defaultPersonLimits(stockOptions.rules, deploymentCaps);
        send(response, 200, limitsView(limits, stockOptions.rules, deploymentCaps, rate));
        return;
      }
      const values = read?.values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw new CommerceError('invalid_input', 'send the numbers as values');
      }
      // A page now sets three numbers; whatever it no longer sets is carried over
      // from what this person already had, not reset to the shipped default.
      const before = (await store.stockLimits(link.userRefHash)) ?? defaultPersonLimits(stockOptions.rules, deploymentCaps);
      // The currency is chosen beside the numbers, not inside them: the page sends
      // `{ values, currency }`, and the numbers are read in that currency.
      const wanted = readPersonLimits(
        { ...(values as Record<string, unknown>), currency: read?.currency ?? (values as Record<string, unknown>).currency },
        stockOptions.rules,
        deploymentCaps,
        before,
        rate,
      );
      const saved = { userRefHash: link.userRefHash, ...wanted, updated_at: at };
      await store.saveStockLimits(saved);
      send(response, 200, { ...limitsView(saved, stockOptions.rules, deploymentCaps, rate), saved: true });
      return;
    }

    // The card vault page: the card a person stored with their passkey, what the
    // vault will let it spend, and the limits Bailey enforces beside it. The signed
    // link is the credential, as on the limits page, and no card number ever
    // reaches this service.
    if (options.stocks && (path === '/vault/data' || (path === '/vault' && method === 'POST') || (path === '/vault/session' && method === 'POST'))) {
      const stockOptions = options.stocks;
      const deploymentCaps = options.caps();
      const read = path === '/vault/data' ? null : await readBody(request);
      const pick = (name: 'u' | 'until' | 'sig'): string | null => {
        const fromQuery = url.searchParams.get(name);
        if (fromQuery !== null) return fromQuery;
        const fromBody = read?.[name];
        return typeof fromBody === 'string' ? fromBody : null;
      };
      const link = readVaultPageLink({
        secret: options.approvalSecret,
        userRefHash: pick('u'),
        until: pick('until'),
        sig: pick('sig'),
        now: at,
      });
      if (!link.ok) {
        send(response, 410, { error: 'not_found', message: link.reason, status: 410 });
        return;
      }
      const userRefHash = link.userRefHash;

      if (path === '/vault/session') {
        if (!options.vaultSessions) throw new CommerceError('merchant_unsupported', 'card storage is not configured');
        // The vault user is filed under the same id opencommerce knows the shopper
        // by, so the card stored here is the one opencommerce can ask to charge.
        const session = await options.vaultSessions.create(userRefHash);
        const expiresAt = Date.parse(session.expires_at);
        await store.rememberVaultSession({
          id: session.id, userRefHash, status: session.status, testMode: session.test_mode,
          createdAt: at, expiresAt: Number.isFinite(expiresAt) ? expiresAt : at + 86_400_000,
        });
        send(response, 200, { url: session.url, expires_at: session.expires_at, test_mode: session.test_mode });
        return;
      }

      if (path === '/vault/data') {
        const vaultUser = await vaultUserFor(userRefHash, at);
        const presets = options.vaultPresets ?? null;
        const storedCardLimit = await store.vaultCardLimit(userRefHash);
        let cards: VaultCardView[] = [];
        let vaultNote: string | null = null;
        if (vaultUser && presets) {
          try {
            cards = await presets.cards(vaultUser.userId);
          } catch (error) {
            vaultNote = error instanceof Error ? error.message : 'the vault did not answer';
          }
        }
        // A cap saved before the card was stored is put on the card now: attaching
        // twice is one attachment, so asking every time is safe.
        let summary = storedCardLimit?.summary ?? null;
        let attached = false;
        if (storedCardLimit && presets && cards.length > 0) {
          try {
            const preset = (await presets.read(storedCardLimit.preset)) ?? (await presets.save(storedCardLimit.preset, storedCardLimit.perDay));
            summary = preset.summary;
            for (const card of cards) {
              if (!preset.attachedCards.includes(card.id)) await presets.attach(storedCardLimit.preset, card.id);
            }
            attached = true;
          } catch (error) {
            vaultNote = error instanceof Error ? error.message : 'the vault did not answer';
          }
        }
        const storedLimits = await store.stockLimits(userRefHash);
        send(response, 200, {
          card: {
            linked: vaultUser !== null,
            test_mode: vaultUser?.testMode ?? false,
            cards: cards.map((card) => ({
              brand: card.brand, last4: card.last4, expiry_month: card.expiryMonth, expiry_year: card.expiryYear,
            })),
            note: vaultNote,
          },
          card_limit: {
            per_day: storedCardLimit?.perDay ?? Number(CARD_LIMIT.default).toFixed(2),
            source: storedCardLimit ? 'saved' : 'default',
            summary,
            attached,
            updated_at: storedCardLimit?.updatedAt ?? null,
            field: cardLimitField(),
          },
          ...limitsView(storedLimits ?? defaultPersonLimits(stockOptions.rules, deploymentCaps), stockOptions.rules, deploymentCaps, await ngnPerUsd()),
          note: 'The card limit is what Agentcard will authorise on your card. The Bailey limits are what your own wallet may move, what a shopping order may cost and what stock buys may spend: neither replaces the other.',
        });
        return;
      }

      // POST /vault: one or both numbers. Everything is checked before anything is
      // written, so a card limit the vault would refuse leaves the Bailey limits as
      // they were rather than half-saved.
      const body = read ?? {};
      let wantedLimits: ReturnType<typeof readPersonLimits> | null = null;
      if (body.values !== undefined) {
        const values = body.values;
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
          throw new CommerceError('invalid_input', 'send the numbers as values');
        }
        const before = (await store.stockLimits(userRefHash)) ?? defaultPersonLimits(stockOptions.rules, deploymentCaps);
        wantedLimits = readPersonLimits(
          { ...(values as Record<string, unknown>), currency: body.currency ?? (values as Record<string, unknown>).currency },
          stockOptions.rules,
          deploymentCaps,
          before,
          await ngnPerUsd(),
        );
      }
      let wantedCard: { perDay: string; cards: string[] } | null = null;
      if (body.card_limit !== undefined && body.card_limit !== null) {
        const raw = body.card_limit;
        const perDay = readCardLimit(typeof raw === 'string' ? raw : (raw as Record<string, unknown>).per_day);
        const vaultUser = await vaultUserFor(userRefHash, at);
        if (!vaultUser) throw new CommerceError('invalid_input', 'add a card to the vault before setting a limit on it');
        const presets = options.vaultPresets ?? null;
        if (!presets) throw new CommerceError('rail_unavailable', 'the card vault is not configured on this deployment');
        const cards = await presets.cards(vaultUser.userId);
        if (cards.length === 0) throw new CommerceError('invalid_input', 'no card is stored in the vault for this person yet');
        wantedCard = { perDay, cards: cards.map((card) => card.id) };
      }
      if (wantedLimits === null && wantedCard === null) {
        throw new CommerceError('invalid_input', 'send limits or a card_limit to save');
      }

      let savedLimits: ReturnType<typeof readPersonLimits> | null = null;
      if (wantedLimits) {
        await store.saveStockLimits({ userRefHash, ...wantedLimits, updated_at: at });
        savedLimits = { ...wantedLimits, updated_at: at };
      }
      let savedCard: Record<string, unknown> | null = null;
      if (wantedCard) {
        const presets = options.vaultPresets as VaultPresets;
        const preset = cardPresetName(userRefHash);
        const saved = await presets.save(preset, wantedCard.perDay);
        for (const cardId of wantedCard.cards) await presets.attach(preset, cardId);
        await store.saveVaultCardLimit({ userRefHash, perDay: wantedCard.perDay, preset, summary: saved.summary, at });
        savedCard = { per_day: wantedCard.perDay, summary: saved.summary, updated_at: at };
      }
      send(response, 200, {
        saved: true,
        ...(savedLimits ? limitsView(savedLimits, stockOptions.rules, deploymentCaps, await ngnPerUsd()) : {}),
        ...(savedCard ? { card_limit: savedCard } : {}),
      });
      return;
    }


    // Solana swaps: quote now, sign on the person's own device, nothing moves here.
    const swapMaxUnits = (): Record<string, number> => ({
      [SOL]: Number(process.env.COMMERCE_SWAP_MAX_SOL ?? 2),
      [USDC]: Number(process.env.COMMERCE_SWAP_MAX_USDC ?? 200),
    });

    if (method === 'GET' && path === '/v1/swap/wallet') {
      if (!solanaEnabled) throw solanaOff();
      if (!privySigner) throw new CommerceError('merchant_unsupported', 'agent signing is not configured');
      const walletAddress = await privySigner.address();
      send(response, 200, {
        address: walletAddress,
        balances: await solBalances(walletAddress),
        chain: 'solana',
        network: 'mainnet',
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        instruction: 'This is the agent wallet on Solana. Show the full address and both balances as returned; say mainnet pays for real swaps and that a swap needs mainnet SOL for the fee.',
      });
      return;
    }

    if (method === 'POST' && path === '/v1/transfer/prepare') {
      if (!solanaEnabled) throw solanaOff();
      const body = await readBody(request);
      const network = body.network === 'mainnet' ? 'mainnet' : 'devnet';
      const to = String(body.to ?? '');
      const amount = String(body.amount ?? '');
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)) throw new CommerceError('invalid_input', 'a Solana destination address is required');
      const lamports = BigInt(Math.round(Number(amount) * 1e9));
      if (lamports <= 0n) throw new CommerceError('invalid_input', 'an amount of SOL to send is required');
      if (lamports > 100_000_000n) throw new CommerceError('spend_cap', 'this service moves at most 0.1 SOL in one transfer');
      if (!privySigner) throw new CommerceError('merchant_unsupported', 'agent signing is not configured');
      const wallet = await privySigner.address();
      const transaction = buildSolTransfer({ from: wallet, to, lamports, blockhash: await latestBlockhash(network) });
      const token = randomBytes(16).toString('hex');
      const summary = `Send ${(Number(lamports) / 1e9)} SOL to ${to.slice(0, 4)}…${to.slice(-4)} on ${network}`;
      pendingSwaps.set(token, { transaction, summary, wallet, mode: 'agent', expiresAt: at + 10 * 60 * 1000,
                                caip2: network === 'devnet' ? 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' : 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' });
      send(response, 200, {
        summary, wallet, network, to, amount,
        approval_url: `${options.reviewBaseUrl.replace(/\/$/, '')}/swap?t=${token}`,
        expires_at: new Date(at + 10 * 60 * 1000).toISOString(),
        instruction: 'Send this link as a message of its own. Nothing moves until the person opens it.',
      });
      return;
    }

    if (method === 'POST' && path === '/v1/swap/quote') {
      if (!solanaEnabled) throw solanaOff();
      const body = await readBody(request);
      const inputMint = fromSymbol(String(body.input ?? 'SOL')) ?? String(body.input ?? '');
      const outputMint = fromSymbol(String(body.output ?? 'USDC')) ?? String(body.output ?? '');
      const amount = String(body.amount ?? '');
      const quote = await swaps.quote(inputMint, outputMint, amount, Number(body.slippage_bps ?? 50));
      const ceiling = swapMaxUnits()[inputMint];
      const units = Number(quote.inAmount) / 10 ** SWAP_MINTS[inputMint]!.decimals;
      if (ceiling !== undefined && units > ceiling) {
        throw new CommerceError('spend_cap',
          `this service swaps at most ${ceiling} ${SWAP_MINTS[inputMint]!.symbol} at a time; asked for ${units}`);
      }
      send(response, 200, {
        input: { mint: inputMint, symbol: SWAP_MINTS[inputMint]!.symbol, amount: formatUnits(quote.inAmount, inputMint) },
        output: { mint: outputMint, symbol: SWAP_MINTS[outputMint]!.symbol, amount: formatUnits(quote.outAmount, outputMint) },
        minimum_received: formatUnits(quote.otherAmountThreshold, outputMint),
        price_impact_pct: quote.priceImpactPct,
        slippage_bps: quote.slippageBps,
        routes: quote.routes,
        instruction: 'A quote only. Nothing moves until the person signs in their own wallet.',
      });
      return;
    }

    if (method === 'POST' && path === '/v1/swap/prepare') {
      if (!solanaEnabled) throw solanaOff();
      const body = await readBody(request);
      const inputMint = fromSymbol(String(body.input ?? 'SOL')) ?? String(body.input ?? '');
      const outputMint = fromSymbol(String(body.output ?? 'USDC')) ?? String(body.output ?? '');
      const amount = String(body.amount ?? '');
      const mode = body.mode === 'agent' ? 'agent' : 'wallet';
      if (mode === 'agent' && !privySigner) {
        throw new CommerceError('merchant_unsupported', 'agent signing is not configured; send a wallet address instead');
      }
      const wallet = mode === 'agent' ? await privySigner!.address() : String(body.wallet ?? '');
      const quote = await swaps.quote(inputMint, outputMint, amount, Number(body.slippage_bps ?? 50));
      const ceiling = swapMaxUnits()[inputMint];
      const units = Number(quote.inAmount) / 10 ** SWAP_MINTS[inputMint]!.decimals;
      if (ceiling !== undefined && units > ceiling) {
        throw new CommerceError('spend_cap',
          `this service swaps at most ${ceiling} ${SWAP_MINTS[inputMint]!.symbol} at a time; asked for ${units}`);
      }
      const prepared = await swaps.prepare(quote, wallet);
      const token = randomBytes(16).toString('hex');
      const summary = `${formatUnits(quote.inAmount, inputMint)} ${SWAP_MINTS[inputMint]!.symbol} → ` +
        `${formatUnits(quote.outAmount, outputMint)} ${SWAP_MINTS[outputMint]!.symbol}`;
      pendingSwaps.set(token, { transaction: prepared.swapTransaction, summary, wallet, mode, expiresAt: at + 10 * 60 * 1000 });
      if (pendingSwaps.size > 20) {
        for (const [key, value] of pendingSwaps) if (value.expiresAt <= at) pendingSwaps.delete(key);
      }
      send(response, 200, {
        summary,
        minimum_received: formatUnits(quote.otherAmountThreshold, outputMint),
        price_impact_pct: quote.priceImpactPct,
        routes: quote.routes,
        wallet,
        mode,
        approval_url: `${options.reviewBaseUrl.replace(/\/$/, '')}/swap?t=${token}`,
        expires_at: new Date(at + 10 * 60 * 1000).toISOString(),
        instruction: 'Send this link to the person as a message of its own. They approve in their wallet; nothing moves before that.',
      });
      return;
    }

    const swapPageMatch = /^\/swap$/.exec(path);
    if (swapPageMatch && method === 'GET') {
      if (!solanaEnabled) {
        return sendHtmlScripted(response, 410, swapPage({ summary: '', wallet: '', expired: true, transaction: '' }));
      }
      const token = url.searchParams.get('t') ?? '';
      const pending = pendingSwaps.get(token);
      if (!pending || pending.expiresAt <= at) {
        return sendHtmlScripted(response, 410, swapPage({ summary: '', wallet: '', expired: true, transaction: '' }));
      }
      return sendHtmlScripted(response, 200, swapPage({ summary: pending.summary, wallet: pending.wallet, expired: false,
                                                        transaction: pending.mode === 'agent' ? '' : pending.transaction,
                                                        token, agent: pending.mode === 'agent' }));
    }

    if (method === 'POST' && path === '/v1/swap/execute') {
      if (!solanaEnabled) throw solanaOff();
      const body = await readBody(request);
      const token = String(body.t ?? '');
      const pending = pendingSwaps.get(token);
      if (!pending || pending.expiresAt <= at) {
        throw new CommerceError('not_found', 'that swap expired or was already used; ask for a fresh quote');
      }
      if (pending.mode !== 'agent') throw new CommerceError('invalid_input', 'this swap is signed in your own wallet');
      if (!privySigner) throw new CommerceError('merchant_unsupported', 'agent signing is not configured');
      pendingSwaps.delete(token);
      let result: { signature: string; transactionId: string | null };
      try {
        result = await privySigner.signAndSend(pending.transaction, pending.caip2);
      } catch (cause) {
        throw new CommerceError('store_unavailable', (cause as Error)?.message || 'the agent wallet could not sign this swap');
      }
      send(response, 200, { signature: result.signature, transaction_id: result.transactionId, summary: pending.summary });
      return;
    }

    if (path === '/console' || path.startsWith('/console/')) {
      const cookies = cookiesOf(request);
      const sessionDeveloper = await (async () => {
        const id = readConsoleCookie(options.approvalSecret, cookies[CONSOLE_COOKIE], at);
        return id === null ? null : store.tryDeveloperById(id);
      })();
      const secure = request.headers['x-forwarded-proto'] === 'https' || Boolean((request.socket as { encrypted?: boolean }).encrypted);
      const cookieFor = (developerId: string) =>
        `${CONSOLE_COOKIE}=${consoleCookie(options.approvalSecret, developerId, at)}; HttpOnly; SameSite=Strict; Path=/console; Max-Age=${CONSOLE_TTL_SECONDS}${secure ? '; Secure' : ''}`;

      if (path === '/console' && method === 'GET') {
        if (!sessionDeveloper) return sendHtml(response, 200, loginPage());
        const noticeKey = url.searchParams.get('notice') ?? '';
        const notice = CONSOLE_NOTICES[noticeKey] ?? '';
        return sendHtml(response, 200, consolePage({
          ...(await consoleData(store, sessionDeveloper, at)),
          ...(notice ? { notice } : {}),
        }));
      }

      if (path === '/console/login' && method === 'POST') {
        const form = await readForm(request);
        const found = await store.developerByKey(String(form.api_key ?? ''));
        if (!found) return sendHtml(response, 401, loginPage('That key was not recognised.'));
        response.writeHead(303, {
          location: '/console',
          'set-cookie': cookieFor(found.id),
          'cache-control': 'no-store',
        });
        response.end();
        return;
      }

      if (path === '/console/logout' && method === 'POST') {
        await readForm(request);
        response.writeHead(303, {
          location: '/console',
          'set-cookie': `${CONSOLE_COOKIE}=; HttpOnly; SameSite=Strict; Path=/console; Max-Age=0`,
          'cache-control': 'no-store',
        });
        response.end();
        return;
      }

      if (path === '/console/webhook' && method === 'POST') {
        if (!sessionDeveloper) return sendHtml(response, 401, loginPage('Sign in again to change the webhook URL.'));
        const form = await readForm(request);
        let notice = 'saved';
        try {
          await store.setWebhookUrl(sessionDeveloper.id, String(form.webhook_url ?? ''));
        } catch {
          notice = 'bad-url';
        }
        response.writeHead(303, { location: `/console?notice=${notice}`, 'cache-control': 'no-store' });
        response.end();
        return;
      }

      if (path === '/console/test-mode' && method === 'POST') {
        if (!sessionDeveloper) return sendHtml(response, 401, loginPage('Sign in again to change test mode.'));
        const form = await readForm(request);
        const on = form.test_mode === 'on';
        await store.setTestMode(sessionDeveloper.id, on);
        response.writeHead(303, { location: `/console?notice=${on ? 'test-on' : 'test-off'}`, 'cache-control': 'no-store' });
        response.end();
        return;
      }

      return sendHtml(response, 404, loginPage('No such console page.'));
    }

    // Agentcard's webhooks are signed with the endpoint's own secret rather than our
    // API key. A vault session that just got its person is written to that person's row.
    if (method === 'POST' && path === '/agentcard/webhooks') {
      const hook = options.vaultWebhook;
      if (!hook) throw new CommerceError('rail_unavailable', 'vault webhooks are not configured');
      const raw = await readRawBody(request);
      if (!verifyAgentcardSignature(raw, String(request.headers['agentcard-signature'] ?? ''), hook.secret, at)) {
        throw new CommerceError('unauthorized', 'the Agentcard signature does not verify');
      }
      const event = parseAgentcardEvent(raw);
      if (!event) throw new CommerceError('invalid_input', 'that is not an Agentcard event');
      const answered = (body: Record<string, unknown>) => { send(response, 200, { received: true, ...body }); };
      if (!eventNamesOurClient(event, hook.clientId)) return answered({ ignored: 'not this client' });
      if (await store.webhookEventSeen(event.id)) return answered({ duplicate: true });
      let linked = false;
      if (event.type === 'vault.session_linked') {
        const sessionId = typeof event.data.vault_session_id === 'string' ? event.data.vault_session_id : '';
        const userId = typeof event.data.user_id === 'string' ? event.data.user_id : '';
        const owner = sessionId ? await store.vaultSession(sessionId) : null;
        // A session we did not mint, or one still without a user id, is acknowledged
        // rather than refused: a failure would only be retried against us.
        if (owner && /^usr_[A-Za-z0-9]{6,}$/.test(userId)) {
          await store.linkVaultUser({ userRefHash: owner.userRefHash, userId, testMode: !event.livemode, at });
          await store.markVaultSessionLinked(sessionId, userId, at);
          linked = true;
        }
      }
      await store.recordWebhookEvent(event.id, 'agentcard', at);
      return answered({ linked, type: event.type });
    }

    // The store sends the person back here after they sign in and consent. No key:
    // the browser is the caller, and the state is what proves which connection it is.
    if (method === 'GET' && (path === CHOWDECK_CALLBACK_PATH || path === '/oauth/callback')) {
      const chowdeck = options.chowdeck ?? null;
      if (!chowdeck) throw new CommerceError('not_found', 'this deployment has no store connection configured');
      const refused = url.searchParams.get('error') ?? '';
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const page = (title: string, body: string) =>
        `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui;max-width:34rem;margin:4rem auto;line-height:1.5"><h1>${title}</h1><p>${body}</p></body></html>`;
      const pageWithLink = (title: string, body: string, linkUrl: string) =>
        `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui;max-width:34rem;margin:4rem auto;line-height:1.5"><h1>${title}</h1><p>${body}</p><p><a href="${linkUrl}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0b1015;color:#fff;text-decoration:none">Open the fresh link</a></p></body></html>`;
      if (refused !== '') {
        response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page('Not connected', 'The store did not authorize this connection. You can close this page and try again.'));
        return;
      }
      if (code === '' || state === '') throw new CommerceError('invalid_input', 'the callback needs a code and a state');
      try {
        const done = await chowdeck.finish({ code, state });
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page('Connected', `Chowdeck is connected until ${new Date(done.expiresAt).toISOString()}. You can close this page.`));
      } catch {
        // An expired link is a person who read the message late, not a fault. The
        // state is ours and still names them, so a fresh one costs one tap here
        // instead of a trip back to the conversation to ask again.
        const fresh = await chowdeck.restart(state).catch(() => null);
        if (fresh !== null) {
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          response.end(
            pageWithLink(
              'That link had expired',
              'Chowdeck took longer than the link is good for. Here is a fresh one, remade for the same account — open it to finish.',
              fresh.url,
            ),
          );
          return;
        }
        response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        response.end(
          page(
            'That link is no longer valid',
            'The sign-in link expired and cannot be remade. Ask Bailey to reconnect Chowdeck — it takes one tap — and you can close this page.',
          ),
        );
      }
      return;
    }

    // The same remaking, for a page that links here before the callback is reached.
    if (method === 'GET' && path === '/v1/connections/chowdeck/restart') {
      const chowdeck = options.chowdeck ?? null;
      if (!chowdeck) throw new CommerceError('not_found', 'this deployment has no store connection configured');
      const state = url.searchParams.get('state') ?? '';
      const fresh = state === '' ? null : await chowdeck.restart(state).catch(() => null);
      if (fresh === null) {
        response.writeHead(410, { 'content-type': 'text/html; charset=utf-8' });
        response.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>That link is no longer valid</title></head><body style="font-family:system-ui;max-width:34rem;margin:4rem auto;line-height:1.5"><h1>That link is no longer valid</h1><p>Ask Bailey to reconnect Chowdeck — it takes one tap. You can close this page.</p></body></html>`,
        );
        return;
      }
      response.writeHead(302, { location: fresh.url });
      response.end();
      return;
    }

    // A browser page that is not one of ours gets the app, which shows its own
    // "Nothing here" page: an unknown address is not an API call missing its key.
    if (method === 'GET' && !path.startsWith('/v1/') && !path.startsWith('/mcp') && !path.startsWith('/.well-known/') && path !== '/healthz' && !path.startsWith('/console') && !path.startsWith('/oauth/') && String(request.headers.accept ?? '').includes('text/html')) {
      if (web !== null) return sendShell(response);
      throw new CommerceError('not_found', 'no such page');
    }

    const developer = await authenticate(request);
    const client = clientOf(request);
    const caps = options.caps(developer.id);
    assertCaps(caps);
    // A person who set their own per-order shopping ceiling is held to it instead
    // of the shipped one; everyone else is held to the deployment's.
    const capsFor = async (userRefHash: string): Promise<Caps> => {
      const stored = await store.stockLimits(userRefHash);
      return stored === null ? caps : capsForPerson(caps, stored);
    };

    // Retirement and replacement of the key that made this call. Revoking takes
    // effect on the next request: the key is dead the moment it is written down.
    // A store connection a person authorizes themselves. The link is theirs to open;
    // nothing here ever sees their password or one-time code.
    if (path === '/v1/connections/chowdeck' && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
      const chowdeck = options.chowdeck ?? null;
      if (!chowdeck) throw new CommerceError('rail_unavailable', 'this deployment has no Chowdeck connection configured');
      if (method === 'GET') {
        const ref = url.searchParams.get('user_ref') ?? '';
        if (ref === '') throw new CommerceError('invalid_input', 'user_ref is required on this endpoint');
        // The same hash a quote resolves, so "connected" here and "not connected"
        // from a merchant call can never be two different lookups: the key is named.
        const connectionHash = store.userRefHash(ref, options.userSalt);
        const tokens = await chowdeck.tokens(connectionHash);
        send(response, 200, {
          provider: 'chowdeck',
          connected: tokens !== null,
          user_ref: ref,
          connection_key: connectionHash.slice(0, 8),
          ...(tokens ? { expires_at: new Date(tokens.expiresAt).toISOString(), scope: tokens.scope } : {}),
        });
        return;
      }
      const body = method === 'DELETE' ? {} : await readBody(request);
      const ref = method === 'DELETE' ? (url.searchParams.get('user_ref') ?? '') : userRefOf(body, true) as string;
      if (ref === '') throw new CommerceError('invalid_input', 'user_ref is required on this endpoint');
      const userRefHash = store.userRefHash(ref, options.userSalt);
      if (method === 'DELETE') {
        send(response, 200, { provider: 'chowdeck', disconnected: await chowdeck.disconnect(userRefHash) });
        return;
      }
      const started = await chowdeck.start(userRefHash);
      send(response, 200, {
        provider: 'chowdeck',
        connect_url: started.url,
        state: started.state,
        expires_at: new Date(started.expiresAt).toISOString(),
        next_step: 'Send connect_url to the person. They sign in to Chowdeck themselves and consent; the store sends them back to /oauth/chowdeck/callback, which stores the connection. Never ask for their password or one-time code.',
      });
      return;
    }

    if (method === 'POST' && path === '/v1/keys/revoke') {
      await readBody(request);
      const retired = await store.revokeDeveloperKey(developer.id, at);
      send(response, 200, {
        developer_id: developer.id,
        revoked: true,
        already: !retired,
        next_step: 'This key no longer works. Ask the operator for another and replace it wherever it is stored; nothing already recorded is deleted.',
      });
      return;
    }
    if (method === 'POST' && path === '/v1/keys/rotate') {
      await readBody(request);
      const fresh = await store.rotateDeveloperKey(developer.id);
      send(response, 200, {
        developer_id: developer.id,
        api_key: fresh.apiKey,
        key_prefix: fresh.keyPrefix,
        replaced: true,
        next_step: 'The old key stops working now. Store this one in its place; it is shown once.',
      });
      return;
    }

    // How a store can be reached, asked before an intent is accepted so a
    // purchase either has a way to happen or says why it does not.
    if (method === 'GET' && path === '/v1/stores/resolve') {
      const asked = String(url.searchParams.get('store') ?? url.searchParams.get('url') ?? '').trim();
      if (!asked) throw new CommerceError('invalid_input', 'pass store= a name or a link');
      const reached = await resolver.resolve(asked);
      send(response, 200, {
        tier: reached.tier,
        store: { host: reached.host, origin: reached.origin, ...(reached.url ? { url: reached.url } : {}) },
        ...(reached.ucp ? { ucp: { version: reached.ucp.version, capabilities: reached.ucp.capabilities } } : {}),
        ...(reached.adapter ? { adapter: reached.adapter.id } : {}),
        ...(reached.reason ? { reason: reached.reason } : {}),
      });
      return;
    }

    // What a page costs, for a store we have no adapter for. Reading a page is
    // safe before anyone has agreed to anything, so this is a quote and not an
    // order: it never adds to a cart or signs.
    if (method === 'GET' && path === '/v1/stores/quote') {
      if (!options.provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to read a page with');
      const asked = String(url.searchParams.get('url') ?? '').trim();
      if (!asked) throw new CommerceError('invalid_input', 'pass url= the product page to read');
      const quote = await quotePage({
        provider: options.provider,
        url: asked,
        userId: developer.id,
        city: String(url.searchParams.get('city') ?? 'Lagos'),
      });
      send(response, 200, {
        store: { url: quote.url, title: quote.title, image: quote.image },
        price: quote.price,
        availability: quote.availability,
        source: quote.source,
      });
      return;
    }

    // Whether a store will deliver to an address, and what it charges: the store's
    // own checkout is walked to its shipping step and nothing is paid, so asking
    // about a city costs the person nothing and places no order.
    if (method === 'POST' && path === '/v1/stores/shipping') {
      if (!options.provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to read a store with');
      const body = await readBody(request);
      const asked = String(body.url ?? '').trim();
      if (!asked) throw new CommerceError('invalid_input', 'pass url= the product page whose delivery you are asking about');
      const address = readDeliveryAddress(body.address);
      const read = await readDelivery({
        provider: options.provider,
        userId: developer.id,
        url: asked,
        address,
        ...(typeof body.variant_id === 'string' && body.variant_id !== '' ? { variantId: body.variant_id } : {}),
        ...(typeof body.quantity === 'number' ? { quantity: body.quantity } : {}),
      });
      send(response, 200, {
        store: { origin: read.origin },
        city: read.city,
        state: read.state,
        reachable: read.reachable,
        methods: read.methods.map((method) => ({ label: method.label, amount: method.amount === null ? null : asAmount(method.amount) })),
        shipping: read.shipping === null ? null : asAmount(read.shipping),
        total: read.total === null ? null : asAmount(read.total),
        currency: read.currency,
        reason: read.reason,
        steps: read.steps,
        note: read.reachable
          ? 'The store offered these shipping methods to this address. The total is what it states with shipping included; nothing was ordered.'
          : 'The store offered no delivery to this address, in its own words above. Nothing was ordered.',
      });
      return;
    }

    // Buying one thing from a store that speaks UCP. The store names the item
    // and the price; the vault opens and drives that checkout and pays it with
    // the person's saved card. The address travels with this request, is handed
    // to the checkout through the vault, and is never kept here.
    if (method === 'POST' && path === '/v1/stores/buy') {
      const body = await readBody(request);
      const payments = options.payments;
      if (!payments) throw new CommerceError('rail_unavailable', 'this deployment has no card vault, so nothing can be bought here');
      const asked = String(body.store ?? '').trim();
      if (!asked) throw new CommerceError('invalid_input', 'pass store= a name or a link');
      const address = readDeliveryAddress(body.address);
      const reached = await resolver.resolve(asked);
      if (reached.tier !== 'ucp' || !reached.ucp) {
        throw new CommerceError(
          'merchant_unsupported',
          `${reached.host} has no UCP checkout, so there is nothing to buy through the protocol yet`,
          { tier: reached.tier, ...(reached.reason ? { reason: reached.reason } : {}) },
        );
      }
      const named = Array.isArray(body.items)
        ? (body.items as Record<string, unknown>[])
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({ id: String(item.id ?? ''), quantity: Number(item.quantity ?? 1) }))
            .filter((item) => item.id !== '' && Number.isInteger(item.quantity) && item.quantity > 0)
        : [];
      const query = typeof body.query === 'string' && body.query.trim() !== '' ? body.query.trim() : undefined;
      const countryCode = typeof body.country === 'string' && /^[A-Za-z]{2}$/.test(body.country.trim())
        ? body.country.trim().toUpperCase()
        : address.country;
      const merchantName = typeof body.merchant_name === 'string' && body.merchant_name.trim() !== '' ? body.merchant_name.trim() : reached.host;
      // The same key retries one purchase; a new one is a second purchase.
      const idempotencyKey = String(request.headers['idempotency-key'] ?? '').trim() || randomUUID();
      let bought;
      try {
        bought = await buyAtUcpStore(
          { payments },
          {
            origin: reached.origin,
            profile: reached.ucp,
            address,
            agentProfile: `${originOf(request)}${AGENT_PROFILE_PATH}`,
            idempotencyKey,
            merchantName,
            countryCode,
            ...(query ? { query } : {}),
            ...(named.length > 0 ? { items: named } : {}),
          },
        );
      } catch (error) {
        // No card the vault can pay with, or one still waiting on its setup page:
        // one link fixes it, and nothing was charged, so this is an approval and
        // not a failure. A retry with the same idempotency key is the same buy.
        if (error instanceof CommerceError && error.code === 'approval_required' && error.details.vault === 'sapiom') {
          const link = await payments.setupLink({ ...(address.email ? { email: address.email } : {}) });
          throw new CommerceError(
            'approval_required',
            `${error.message}. Nothing was charged. Open the setup link with the person, let them add a card and a budget, then send the same request again`,
            { ...error.details, setup_url: link.url },
          );
        }
        throw error;
      }
      const placed = bought.transaction.order?.outcome === 'confirmed';
      send(response, placed ? 201 : 200, {
        store: bought.store,
        items: bought.items,
        currency: bought.currency,
        idempotency_key: idempotencyKey,
        transaction: {
          id: bought.transaction.transactionId,
          step: bought.transaction.step,
          next_action: bought.transaction.nextAction,
          ...(bought.transaction.approvalUrl ? { approval_url: bought.transaction.approvalUrl } : {}),
          ...(bought.transaction.order ? { order: bought.transaction.order } : {}),
          ...(bought.transaction.total ? { total: bought.transaction.total } : {}),
        },
        next_step: placed
          ? 'the store confirmed the order in its own words; that is the purchase'
          : bought.transaction.step === 'approval'
            ? 'the person approves this purchase on the link before anything is charged'
            : bought.transaction.step === 'security_code'
              ? 'the vault needs the security code of the card on file from the person'
              : 'the vault is still working on the checkout; ask it for the transaction rather than sending the purchase again',
      });
      return;
    }

    // A store with no adapter and no UCP checkout: the browser path. The order and
    // its ceiling are created here, so the person can approve a number before any
    // storefront is driven. The page itself is placed on the next call.
    if (method === 'POST' && path === '/v1/stores/checkout') {
      const body = await readBody(request);
      if (!options.provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to drive a store with');
      const productUrl = String(body.url ?? '').trim();
      if (!/^https?:\/\//.test(productUrl)) throw new CommerceError('invalid_input', 'pass url: the product page to buy from');
      const variantId = String(body.variant_id ?? '').trim();
      if (variantId === '') throw new CommerceError('invalid_input', 'pass variant_id: the id the store’s own cart takes');
      const quantity = Number.isInteger(body.quantity) ? Number(body.quantity) : 1;
      if (quantity < 1 || quantity > 10) throw new CommerceError('invalid_input', 'a quantity is 1 to 10');
      const price = body.price as Record<string, unknown> | undefined;
      if (!price || typeof price.amount !== 'string' || typeof price.currency !== 'string') {
        throw new CommerceError('invalid_input', 'price { amount, currency } is required, as the page stated it');
      }
      const unitPrice = parseMoney(price.amount, price.currency as Currency);
      const title = typeof body.title === 'string' && body.title.trim() !== ''
        ? body.title.trim().slice(0, 200)
        : new URL(productUrl).hostname;
      const address = readDeliveryAddress(body.address);
      const ref = userRefOf(body, true) as string;
      const subtotal = { currency: unitPrice.currency, units: unitPrice.units * quantity };
      const maxSpendRaw = body.max_spend as Record<string, unknown> | undefined;
      const maxSpend = maxSpendRaw && typeof maxSpendRaw.amount === 'string' && typeof maxSpendRaw.currency === 'string'
        ? parseMoney(maxSpendRaw.amount, maxSpendRaw.currency as Currency)
        : subtotal;
      if (maxSpend.currency !== subtotal.currency) {
        throw new CommerceError('invalid_input', 'max_spend must be in the currency the page priced');
      }
      if (maxSpend.units < subtotal.units) {
        throw new CommerceError('invalid_input', 'max_spend is below the price the page states, so nothing could be bought');
      }
      const nothing = { currency: unitPrice.currency, units: 0 };
      const terms: QuoteTerms = {
        merchant: new URL(productUrl).host,
        itemId: variantId,
        title,
        quantity,
        unitPrice,
        subtotal,
        fees: { delivery: nothing, service: nothing, other: [] },
        total: subtotal,
        // Shipping and tax only appear at the store's own checkout, so this is a ceiling.
        totalIsFinal: false,
        paymentMethod: 'bank_transfer',
        mode: 'browser',
        delivery: { summary: `${address.city}, ${address.state}`, targetHash: hashTerms(address) },
        createdAt: at,
        expiresAt: at + 30 * 60_000,
      };
      const quoteId = `qte_${randomUUID().replaceAll('-', '')}`;
      await store.rememberQuote(developer.id, quoteId, terms, at);
      const created = await store.createOrder({
        developerId: developer.id,
        merchant: terms.merchant,
        quoteId,
        termsHash: hashTerms(terms),
        title,
        quantity,
        total: subtotal,
        maxSpend,
        userRefHash: store.userRefHash(ref, options.userSalt),
        // The same key retries one order; a new one is a second order.
        idempotencyKey: String(body.idempotency_key ?? request.headers['idempotency-key'] ?? '').trim() || randomUUID(),
        city: address.city,
        device: body.device === 'mobile' ? 'mobile' : 'desktop',
      }, await capsFor(store.userRefHash(ref, options.userSalt)), at, await ngnPerUsd());
      const stored = created.status === 'quoted'
        ? await store.recordEvent(developer.id, created.id, { type: 'approval_opened', actor: 'system' }, { now: at })
        : created;
      // Where to drive later, and the item the cart takes.
      await store.setCheckoutUrl(stored.id, productUrl);
      report(developer.id, client, ref, 'order_created', stored.merchant, stored.total, stored.id);
      notify(stored);
      send(response, 201, {
        ...orderView(stored, await cardApprovalNeeded(stored)),
        paying: paymentModeStatement(stored.merchant, terms.mode, { genesis: isGenesisTerms(terms), card: terms.paymentMethod === 'card' && !isGenesisTerms(terms) }),
        checkout_url: productUrl,
        next_step: 'No approval page is opened for this order: call POST /v1/orders/:id/place-transfer to drive the store, place the order and hand back the account and order number to pay from their own bank.',
      });
      return;
    }

    if (method === 'GET' && path === '/v1/usage/summary') {
      send(response, 200, {
        active_developers: await store.activeDevelopers(30, at),
        consumers: {
          week: {
            all: await store.consumers(undefined, 'week', at),
            bailey: await store.consumers('bailey', 'week', at),
            mcp: await store.consumers('mcp', 'week', at),
          },
          month: {
            all: await store.consumers(undefined, 'month', at),
            bailey: await store.consumers('bailey', 'month', at),
            mcp: await store.consumers('mcp', 'month', at),
          },
        },
        orders_by_status: await store.ordersByStatus(developer.id),
        funnel: await store.funnel(developer.id),
        merchant_success: await store.merchantSuccessRate(),
      });
      return;
    }

    if (method === 'GET' && path === '/v1/usage/events') {
      send(response, 200, { events: await store.events(developer.id, 50) });
      return;
    }

    // Tokenized stocks: a catalogue, one-off buys, and repeating plans whose
    // scheduled runs are bounded by the same rules as a person's own click.
    if (options.stocks) {
      const stocks = options.stocks;
      const { rules } = stocks;

      /**
       * A live transfer is only signed when the person's own authenticator
       * approved these exact terms in the last few minutes. Without that, the
       * answer is the page where they can give it.
       */
      const requirePasskey = async (userRefHash: string, terms: SendTerms) => {
        const wanted = normaliseTerms(terms);
        const approved = await store.claimSendApproval(userRefHash, termsHash(wanted), APPROVAL_WINDOW_MS, at);
        if (approved) return;
        const link = approveLink({
          secret: options.approvalSecret,
          origin: originOf(request),
          userRefHash,
          terms: wanted,
          now: at,
        });
        throw new CommerceError(
          'approval_required',
          "this transfer needs the person's passkey first; nothing moved. Open the approval link and ask them to approve it, then retry the same transfer",
          { approval_url: link.url, expires_at: link.expires_at },
        );
      };

      // The numbers that govern one person: theirs when they set any, the
      // deployment's defaults until then.
      const personOf = async (userRefHash: string) => {
        const limits = (await store.stockLimits(userRefHash)) ?? defaultPersonLimits(rules, caps);
        return { limits, rules: rulesForPerson(rules, limits), caps: sendCaps(limits) };
      };

      if (method === 'GET' && path === '/v1/stocks') {
        // One catalogue per rail: Coinbase's contracts on Base, CoinGecko's mints
        // on Solana. `?chain=` narrows it; the default answers for both.
        const wanted = String(url.searchParams.get('chain') ?? 'all').trim().toLowerCase();
        if (wanted !== 'all' && wanted !== 'base' && wanted !== 'solana') {
          throw new CommerceError('invalid_input', 'chain must be base, solana or all');
        }
        if (wanted === 'solana' && !solanaEnabled) throw solanaOff();
        const body: Record<string, unknown> = {
          network: rules.network,
          enabled: rules.enabled,
          hard_cap: asAmount(rules.hardCap),
          limits: {
            per_buy: asAmount(rules.limits.perBuy),
            weekly: asAmount(rules.limits.weekly),
            // These are where a person starts, not what is enforced on them:
            // their own page replaces both numbers, and /v1/stocks/limits says so.
            defaults: true,
            symbols: rules.limits.symbols,
            slippage_bps: rules.slippageBps,
          },
        };
        if (wanted !== 'solana') {
          const tokens = await stocks.catalogue.tokens();
          body.chain = await stocks.catalogue.chain().catch(() => null);
          body.stocks = tokens.map((token) => ({
            symbol: token.symbol,
            name: token.name,
            address: token.address,
            decimals: token.decimals,
            chain: 'base',
          }));
        }
        if (wanted !== 'base' && solanaEnabled) {
          // An empty catalogue and an unreachable one look identical to a person, so
          // the failure travels with the answer instead of becoming zero rows.
          let solana: Awaited<ReturnType<typeof stocks.solana.stocks.stocks>> = [];
          let catalogueError: string | null = null;
          try {
            solana = await stocks.solana.stocks.stocks();
          } catch (error) {
            catalogueError = error instanceof CommerceError ? error.message : 'the CoinGecko catalogue could not be read';
          }
          body.solana = {
            // The category is the catalogue: a new issuer listing appears here without a deploy.
            source: 'coingecko',
            gate: {
              min_pool_usd: stocks.solana.gate.minReserveUsd,
              max_impact_pct: stocks.solana.gate.maxImpactPct,
            },
            ...(catalogueError ? { error: catalogueError } : {}),
            stocks: solana.map((stock) => ({
              id: stock.id,
              symbol: stock.symbol,
              name: stock.name,
              mint: stock.mint,
              price_usd: stock.priceUsd,
              market_cap_usd: stock.marketCapUsd,
              volume_24h_usd: stock.volume24hUsd,
              ath_usd: stock.athUsd,
              ath_change_pct: stock.athChangePct,
              chain: 'solana',
            })),
          };
        }
        if (!solanaEnabled) body.note = 'Solana is switched off on this deployment; only Base is in use.';
        send(response, 200, body);
        return;
      }

      // Where the agent's own wallets are, so "what is your address?" has an answer
      // that is true even when one rail has no wallet configured.
      if (method === 'GET' && path === '/v1/stocks/wallets') {
        // A wallet belongs to a person, not to the deployment: two people asking
        // get two addresses, and the same person gets the same one everywhere.
        const person = String(url.searchParams.get('user_ref') ?? '').trim();
        const walletOf = async (
          chain: 'base' | 'solana',
          signer: { walletFor(key: string): Promise<{ walletId: string; address: string }> } | null | undefined,
        ) => {
          if (!person) {
            return { configured: false, address: null, reason: 'each person has their own wallet; pass user_ref to see yours' };
          }
          if (!signer) return { configured: false, address: null, reason: `no ${chain} signing wallet is configured on this deployment` };
          try {
            const wallet = await userWallet({
              store,
              signer,
              chain,
              userRefHash: store.userRefHash(person, options.userSalt),
              now: now(),
            });
            return { configured: true, address: wallet.address, reason: null };
          } catch (error) {
            // The script's own words are the only way to tell a missing wallet id
            // from a rejected key, so they travel with the answer.
            const said = error instanceof Error ? error.message.trim().split('\n')[0] : '';
            return { configured: false, address: null, reason: said || 'the wallet could not be created' };
          }
        };
        const base = await walletOf('base', stocks.signer);
        const solana = solanaEnabled ? await walletOf('solana', stocks.solana.signer) : null;
        send(response, 200, {
          network: rules.network,
          base: { ...base, asset: 'USDC on Base' },
          solana: solana === null ? null : { ...solana, asset: 'USDC on Solana' },
          note: solanaEnabled
            ? 'These are this person\'s own wallets, created for them. Every wallet starts empty: fund it with USDC on the right chain before a live buy, and the mock network needs no funding at all.'
            : 'This is this person\'s own wallet, created for them. Solana is switched off on this deployment, so only the Base wallet is in use. Every wallet starts empty: fund it with USDC on Base before a live buy, and the mock network needs no funding at all.',
        });
        return;
      }

      // What those wallets hold, read from each chain rather than assumed. A
      // chain that does not answer says so; it is never reported as a zero.
      if (method === 'GET' && path === '/v1/stocks/balance') {
        const person = String(url.searchParams.get('user_ref') ?? '').trim();
        if (!person) throw new CommerceError('invalid_input', 'pass user_ref so the wallet belongs to someone');
        const userRefHash = store.userRefHash(person, options.userSalt);
        const read = async (chain: 'base' | 'solana') => {
          const symbol = chain === 'base' ? 'ETH' : 'SOL';
          const signer = chain === 'base' ? stocks.signer : stocks.solana.signer;
          if (!signer) {
            return {
              chain, address: null, native_symbol: symbol, native: null, usdc: null, read_on: 'mainnet' as const,
              error: `no ${chain} signing wallet is configured on this deployment`,
            };
          }
          try {
            const wallet = await userWallet({ store, signer, chain, userRefHash, now: now() });
            // A test deployment's wallet sits on Sepolia and devnet, so that is where
            // its balance is read. Reading mainnet would report zero for a funded
            // test wallet and tell the person their money had gone.
            const on = rules.network === 'mainnet' ? 'mainnet' : chain === 'base' ? 'sepolia' : 'devnet';
            return chain === 'base'
              ? await readBaseBalance(wallet.address, { network: on as 'mainnet' | 'sepolia' })
              : await readSolanaBalance(wallet.address, { network: on as 'mainnet' | 'devnet' });
          } catch (error) {
            const said = error instanceof Error ? error.message.trim().split('\n')[0] : '';
            return {
              chain, address: null, native_symbol: symbol, native: null, usdc: null, read_on: 'mainnet' as const,
              error: said || 'the wallet could not be read',
            };
          }
        };
        const [base, solana] = await Promise.all([read('base'), solanaEnabled ? read('solana') : Promise.resolve(null)]);
        send(response, 200, {
          network: rules.network,
          read_on: rules.network === 'mainnet' ? 'mainnet' : 'testnet',
          base,
          solana,
          note: [
            rules.network === 'mainnet'
              ? 'Balances are read on mainnet, where the wallet is funded.'
              : `Balances are read on the test networks (Base Sepolia and Solana devnet), where this deployment's wallet lives. Fund it there and a transfer signs the same way a mainnet one would.`,
            solanaEnabled ? '' : 'Solana is switched off on this deployment; only the Base balance is read.',
          ].filter((part) => part !== '').join(' '),
        });
        return;
      }

      // What this person set, and the page that changes it. The link is the
      // answer: a model can hand it over, but never sets a limit itself.
      if (method === 'GET' && path === '/v1/stocks/limits') {
        const person = String(url.searchParams.get('user_ref') ?? '').trim();
        if (!person) throw new CommerceError('invalid_input', 'pass user_ref so the limits belong to someone');
        const userRefHash = store.userRefHash(person, options.userSalt);
        const stored = await store.stockLimits(userRefHash);
        const limits = stored ?? defaultPersonLimits(rules, caps);
        const link = limitsLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash, now: at });
        send(response, 200, {
          ...limitsView(limits, rules, caps, await ngnPerUsd()),
          url: link.url,
          expires_at: link.expires_at,
          note: "These are this person's own numbers, shown in the currency they chose. Show them the link to change them; never set a limit on their behalf.",
        });
        return;
      }

      // The link a person opens to create their passkey, before any transfer
      // exists. Enrolment is theirs alone: this mints the link and reports whether
      // one is already saved, and never creates a credential itself.
      if (method === 'GET' && path === '/v1/passkeys/link') {
        const person = String(url.searchParams.get('user_ref') ?? '').trim();
        if (!person) throw new CommerceError('invalid_input', 'pass user_ref so the passkey belongs to someone');
        const userRefHash = store.userRefHash(person, options.userSalt);
        const passkey = await store.stockPasskey(userRefHash);
        const passkeys = await store.stockPasskeys(userRefHash);
        const link = passkeyLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash });
        send(response, 200, {
          url: link.url,
          passkey_url: link.url,
          expires_at: link.expires_at,
          enrolled: passkey !== null,
          enrolled_at: passkey?.createdAt ?? null,
          // A passkey is made for one site: these are the domains that already have one.
          domains: passkeys.map((entry) => entry.rpId).filter((domain) => domain !== ''),
          note: 'Open this link to create the passkey, or to see and remove the passkeys this person has. It is what approves every payment and is required before a card can be saved; the model never holds it.',
        });
        return;
      }

      // One transfer out of the person's own wallet. A model can ask for it, but
      // the shape is checked here and re-checked by the signer script, and a live
      // send needs the person to have confirmed it in so many words.
      if (method === 'POST' && path === '/v1/stocks/send') {
        const body = await readBody(request);
        const person = String(body.user_ref ?? '').trim();
        if (!person) throw new CommerceError('invalid_input', 'pass user_ref so the transfer leaves the right wallet');
        const chain = chainOf(body.chain);
        if (chain === 'solana' && !solanaEnabled) throw solanaOff();
        const asset = String(body.asset ?? 'usdc').trim().toLowerCase();
        // Production moves stablecoins: USDC on Base and, as an SPL token, on Solana.
        // A test deployment signs native sends too, so the whole ceremony can be
        // walked on a chain whose money is worthless before any of it is real.
        const testnet = rules.network !== 'mainnet';
        // Every transfer is written down as it leaves: the hash when it went, the
        // reason when it did not. A log that kept only the happy path could not
        // answer "did that go through?".
        const logTransfer = async (
          entry: { userRefHash: string; chain: 'base' | 'solana'; asset: string; to: string; amount: string; amountUnits: string; symbol: string },
          sendIt: () => Promise<{ txHash: string; explorer: string }>,
        ): Promise<{ txHash: string; explorer: string }> => {
          try {
            const sent = await sendIt();
            await store.recordStockTransfer({ ...entry, network: rules.network, outcome: 'sent', txHash: sent.txHash, explorer: sent.explorer });
            return sent;
          } catch (error) {
            const said = error instanceof Error ? error.message.trim().split('\n')[0] : '';
            await store.recordStockTransfer({
              ...entry,
              network: rules.network,
              outcome: 'failed',
              reason: said || 'the transfer failed',
            });
            throw error;
          }
        };

        if (asset === 'native' && chain === 'base') {
          throw new CommerceError('invalid_input', 'Base moves USDC here, not ETH; send SOL on Solana to test a native transfer');
        }
        if (asset === 'native' && !testnet) {
          throw new CommerceError('invalid_input', 'this wallet moves stablecoins on mainnet; native sends are only signed on the test networks');
        }
        if (asset !== 'usdc' && asset !== 'native') {
          throw new CommerceError('invalid_input', 'an asset of usdc or native is required');
        }
        if (chain === 'solana') {
          const solanaSigner = stocks.solana?.signer;
          if (!solanaSigner) throw new CommerceError('rail_unavailable', 'no Solana signing wallet is configured on this deployment');
          const to = String(body.to ?? '').trim();
          const amount = String(body.amount ?? '').trim();
          const userRefHash = store.userRefHash(person, options.userSalt);
          const theirs = await personOf(userRefHash);
          const cluster = testnet ? 'devnet' : 'mainnet';
          const wallet = await userWallet({ store, signer: solanaSigner, chain: 'solana', userRefHash, now: now() });

          if (asset === 'usdc') {
            // A stablecoin lives in a token account, so the recipient's is derived
            // before anything is built: the create rides along only when it is new,
            // and a wallet holding none of the mint is told so instead of paying a
            // fee for a transfer that cannot land.
            const mint = SOLANA_USDC[cluster];
            const rpc = options.solanaFetch ?? fetch;
            if (!(await accountExists(cluster, associatedTokenAddress(wallet.address, mint), rpc))) {
              throw new CommerceError(
                'invalid_input',
                `this wallet holds no USDC token account on ${cluster === 'devnet' ? 'devnet' : 'Solana'} yet; fund it with USDC first`,
              );
            }
            const createDestination = !(await accountExists(cluster, associatedTokenAddress(to, mint), rpc));
            const plan = planSolanaUsdcTransfer(
              { from: wallet.address, to, amount, cluster, blockhash: await latestBlockhash(cluster, rpc), createDestination },
              theirs.caps,
            );
            if (!testnet) await requirePasskey(userRefHash, { chain: 'solana', asset: 'usdc', to: plan.to, amount: plan.amount });
            const sent = await logTransfer(
              { userRefHash, chain: 'solana', asset: 'usdc', to: plan.to, amount: plan.amount, amountUnits: String(plan.amount_units), symbol: plan.symbol },
              async () => {
                const { signature } = await solanaSigner.sendUsdc(
                  plan.transaction,
                  { to: plan.to, mint, sourceAta: associatedTokenAddress(wallet.address, mint), destinationAta: plan.destination_ata, amountUnits: BigInt(plan.amount_units) },
                  wallet.walletId,
                  { cluster },
                );
                return { txHash: signature, explorer: solscanTx(signature, cluster) };
              },
            );
            send(response, 201, {
              sent: true, mock: false, network: rules.network, chain: 'solana', asset: 'usdc', to: plan.to, amount: plan.amount,
              symbol: plan.symbol, from: wallet.address, signature: sent.txHash, explorer: sent.explorer,
              cap: plan.cap, reason: null, destination_ata: plan.destination_ata, created_destination: plan.created_destination,
            });
            return;
          }

          const plan = planSolanaTransfer({ asset: 'native', from: wallet.address, to, amount, blockhash: await latestBlockhash(cluster) }, theirs.caps);
          if (!testnet) await requirePasskey(userRefHash, { chain: 'solana', asset: 'native', to: plan.to, amount: plan.amount });
          const sent = await logTransfer(
            { userRefHash, chain: 'solana', asset: 'native', to: plan.to, amount: plan.amount, amountUnits: String(plan.lamports), symbol: plan.symbol },
            async () => {
              const { signature } = await solanaSigner.sendTransfer(plan.transaction, { to: plan.to, lamports: plan.lamports }, wallet.walletId, { cluster });
              return { txHash: signature, explorer: solscanTx(signature, cluster) };
            },
          );
          send(response, 201, {
            sent: true, mock: false, network: rules.network, chain: 'solana', asset: 'native', to: plan.to, amount: plan.amount,
            symbol: plan.symbol, from: wallet.address, signature: sent.txHash, explorer: sent.explorer,
            cap: plan.cap, reason: null,
          });
          return;
        }
        const to = String(body.to ?? '').trim();
        const amount = String(body.amount ?? '').trim();
        const userRefHash = store.userRefHash(person, options.userSalt);
        const theirs = await personOf(userRefHash);
        // Address, amount and their own cap first, so a bad request touches no wallet.
        validateSend({ chain, asset, to, amount }, theirs.caps);
        const symbol = asset === 'usdc' ? 'USDC' : chain === 'base' ? 'ETH' : 'SOL';

        // Both networks sign: Sepolia's transfers are real transactions too, on a
        // chain whose money is worthless, so a person can watch one land before
        // trusting the same path with their own funds. The caps and the request
        // checks are the same ones a mainnet send answers to; the passkey belongs
        // to money that is worth something, as before.
        const baseSigner = stocks.signer;
        if (!baseSigner) throw new CommerceError('rail_unavailable', 'no Base signing wallet is configured on this deployment');
        const wallet = await userWallet({ store, signer: baseSigner, chain: 'base', userRefHash, now: now() });
        const plan = planBaseTransfer({ asset, to, amount }, theirs.caps, rules.network);
        if (rules.network === 'mainnet') {
          await requirePasskey(userRefHash, { chain: 'base', asset, to, amount: plan.amount });
        }
        const sent = await logTransfer(
          { userRefHash, chain, asset, to: plan.recipient, amount: plan.amount, amountUnits: plan.amount_units, symbol: plan.symbol },
          async () => {
            const { hash } = await baseSigner.transfer(
              { chainId: plan.chain_id, asset: plan.asset, to: plan.recipient, amountUnits: plan.amount_units },
              wallet.walletId,
            );
            return { txHash: hash, explorer: basescanTx(rules.network, hash) };
          },
        );
        send(response, 201, {
          sent: true, mock: false, network: rules.network, chain, asset, to: plan.recipient, amount: plan.amount,
          symbol: plan.symbol, from: wallet.address, signature: sent.txHash, explorer: sent.explorer,
          cap: plan.cap, reason: null,
        });
        return;
      }

      if (method === 'POST' && path === '/v1/stocks/buy') {
        const body = await readBody(request);
        const userRef = String(body.user_ref ?? '');
        const userRefHash = store.userRefHash(userRef, options.userSalt);
        const amount = parseMoney(String(body.amount ?? ''), 'USD');
        const theirs = await personOf(userRefHash);
        // A mainnet buy is a real transaction, so it needs the person's approval;
        // the mock network exists precisely so a first run needs no ceremony.
        if (rules.network === 'mainnet') requireApproval(request, body, userRefHash, 'stock_buy');
        const chain = chainOf(body.chain);
        if (chain === 'solana' && !solanaEnabled) throw solanaOff();
        if (chain === 'solana') {
          const stock = await stocks.solana.stocks.find(String(body.symbol ?? ''));
          const bought = await buySolanaStock(
            {
              store,
              rules: theirs.rules,
              stocks: stocks.solana.stocks,
              jupiter: stocks.solana.jupiter,
              cluster: stocks.solana.cluster,
              signer: stocks.solana.signer,
              gate: stocks.solana.gate,
              now,
            },
            { userRefHash, stock, usdcAmount: amount },
          );
          send(response, 201, {
            buy: bought,
            next_step: bought.mock
              ? 'A mock fill at the CoinGecko pool price on Solana. Nothing was signed and no real token was bought.'
              : 'Report the explorer link; the chain confirms the swap, not this response.',
          });
          return;
        }
        const token = await stocks.catalogue.find(String(body.symbol ?? ''));
        const bought = await buyStock(
          { store, rules: theirs.rules, dex: stocks.dex, chain: stocks.chain, signer: stocks.signer, now },
          { userRefHash, token, usdcAmount: amount },
        );
        send(response, 201, {
          buy: bought,
          next_step: bought.mock
            ? 'A mock fill on Base Sepolia. Nothing was signed and no real token was bought.'
            : 'Report the explorer link; the chain confirms the swap, not this response.',
        });
        return;
      }

      if (method === 'POST' && path === '/v1/stocks/plans') {
        const body = await readBody(request);
        const userRefHash = store.userRefHash(String(body.user_ref ?? ''), options.userSalt);
        const amount = parseMoney(String(body.amount ?? ''), 'USD');
        const symbol = String(body.symbol ?? '').trim().toUpperCase();
        const frequency = parseFrequency(body.frequency);
        const rule = parseRule(body.rule);
        if (rules.network === 'mainnet') requireApproval(request, body, userRefHash, 'stock_plan_create');
        const chain = chainOf(body.chain);
        if (chain === 'solana' && !solanaEnabled) throw solanaOff();
        // A plan that could never run is refused at creation, with the reason.
        const token = chain === 'solana'
          ? await stocks.solana.stocks.find(symbol)
          : await stocks.catalogue.find(symbol);
        const spent = { currency: 'USD' as const, units: await store.stockSpentSince(userRefHash, at - 604_800_000) };
        void remainingThisWeek((await personOf(userRefHash)).rules.limits, spent);
        const plan = await store.createStockPlan({
          userRefHash,
          symbol: token.symbol,
          usdcUnits: amount.units,
          frequency,
          rule: serializeRule(rule),
          chain,
          nextRunAt: nextRunAt(frequency, at),
          now: at,
        });
        send(response, 201, {
          plan: planView(plan),
          summary: describePlans([plan]),
          next_step: 'A scheduled run inside the limits buys without asking; anything outside them is refused and recorded.',
        });
        return;
      }

      if (method === 'GET' && path === '/v1/stocks/plans') {
        const userRefHash = store.userRefHash(String(url.searchParams.get('user_ref') ?? ''), options.userSalt);
        const plans = await store.stockPlans(userRefHash);
        send(response, 200, { plans: plans.map(planView), summary: describePlans(plans) });
        return;
      }

      const cancelPlan = /^\/v1\/stocks\/plans\/(pln_[0-9a-f]{24})\/cancel$/.exec(path);
      if (cancelPlan && method === 'POST') {
        const body = await readBody(request);
        const userRefHash = store.userRefHash(String(body.user_ref ?? ''), options.userSalt);
        const plan = await store.stockPlan(cancelPlan[1] as string);
        if (plan.userRefHash !== userRefHash) throw new CommerceError('not_found', 'no such plan for this person');
        if (rules.network === 'mainnet') requireApproval(request, body, userRefHash, 'stock_plan_cancel');
        const cancelled = await store.updateStockPlan(plan.id, { active: false }, at);
        send(response, 200, { plan: planView(cancelled), cancelled: true });
        return;
      }

      // Every transfer out of this person's wallet, on either chain, newest first.
      if (method === 'GET' && path === '/v1/stocks/transfers') {
        const person = String(url.searchParams.get('user_ref') ?? '').trim();
        if (!person) throw new CommerceError('invalid_input', 'pass user_ref so the log belongs to someone');
        const wanted = url.searchParams.get('chain');
        if (wanted !== null && wanted !== 'base' && wanted !== 'solana') {
          throw new CommerceError('invalid_input', 'chain is base or solana');
        }
        const asked = Number(url.searchParams.get('limit') ?? '20');
        const userRefHash = store.userRefHash(person, options.userSalt);
        const transfers = await store.stockTransfers(userRefHash, {
          ...(wanted === null ? {} : { chain: wanted as 'base' | 'solana' }),
          ...(Number.isFinite(asked) ? { limit: asked } : {}),
        });
        send(response, 200, {
          transfers: transfers.map(stockTransferView),
          summary: describeTransfers(transfers),
          note: 'A transfer is listed once it has a hash, and a refused one is listed with the reason. The explorer link is the chain\'s own witness.',
        });
        return;
      }

      if (method === 'GET' && path === '/v1/stocks/attempts') {
        const userRefHash = store.userRefHash(String(url.searchParams.get('user_ref') ?? ''), options.userSalt);
        const attempts = await store.stockAttempts(userRefHash, 20);
        send(response, 200, {
          attempts: attempts.map(attemptView),
          summary: attempts.length === 0
            ? 'No stock buys yet.'
            : attempts.map((attempt) => `${attemptView(attempt).at} ${attempt.symbol} ${attempt.outcome}: ${attempt.reason}`).join('\n'),
        });
        return;
      }

      if (method === 'GET' && path === '/v1/stocks/positions') {
        const userRefHash = store.userRefHash(String(url.searchParams.get('user_ref') ?? ''), options.userSalt);
        const held = await store.stockPositions(userRefHash);
        const costs = new Map((await store.stockCostBySymbol(userRefHash)).map((row) => [row.symbol, row.usdcUnits]));
        const holdings = [];
        const prices = new Map<string, number | null>();
        for (const position of held) {
          // A holding can come from either rail, and only its own chain knows its precision and its price.
          let decimals: number;
          let livePrice: number | null = null;
          try {
            decimals = (await stocks.catalogue.find(position.symbol)).decimals;
            // The mock network posts one price on Base, so a position there is never unpriced.
            if (rules.network === 'sepolia') livePrice = 1_000_000;
          } catch {
            const stock = await stocks.solana.stocks.find(position.symbol).catch(() => null);
            const liquidity = stock ? await stocks.solana.stocks.liquidity(stock.mint).catch(() => null) : null;
            decimals = liquidity?.decimals ?? 8;
            // The Solana mock still prices from CoinGecko's pools, so its holdings are marked at the market.
            livePrice = liquidity?.priceUsd ? Math.round(liquidity.priceUsd * 1_000_000) : null;
          }
          holdings.push({
            symbol: position.symbol,
            decimals,
            tokensAtomic: position.tokensAtomic,
            costUnits: costs.get(position.symbol) ?? 0,
          });
          // A Solana holding is marked at the pool, which is the price a fill would meet;
          // a recorded quote is only used when no pool could be read.
          prices.set(position.symbol, livePrice ?? (await store.latestStockQuote(position.symbol))?.priceMicros ?? null);
        }
        send(response, 200, portfolioView({
          holdings,
          prices,
          spentThisWeek: { currency: 'USD', units: await store.stockSpentSince(userRefHash, at - 604_800_000) },
          weeklyLimit: (await personOf(userRefHash)).rules.limits.weekly,
        }));
        return;
      }
    }

    // Login handoff: the person signs in at the merchant themselves, and the
    // browser state they produce is the only thing we keep.
    const sessionMatch = /^\/v1\/sessions\/([a-z0-9_-]+)$/.exec(path);
    if (sessionMatch) {
      const merchant = sessionMatch[1] as string;
      const adapter = options.registry.list().find((entry) => entry.id === merchant);
      if (!adapter) throw new CommerceError('not_found', `merchant ${merchant} is not supported`);
      if (!adapter.loginHandoff || !adapter.linkSession) {
        throw new CommerceError('merchant_unsupported', `${merchant} does not use a person's own login`);
      }
      if (method === 'GET') {
        const handoff = adapter.loginHandoff();
        const ref = url.searchParams.get('user_ref');
        if (ref !== null && (ref.length === 0 || ref.length > 200)) {
          throw new CommerceError('invalid_input', 'user_ref must be 1 to 200 characters');
        }
        send(response, 200, {
          merchant,
          login_url: handoff.url,
          instructions: handoff.instructions,
          signin: { tool: 'bailey_browse', open: handoff.url, then: 'signin', finish: 'signin_finish' },
          chat_never_carries: ['password', 'pin', 'one_time_code', 'card'],
        });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(request);
        assertNoChatSecret(body);
        const ref = userRefOf(body, false);
        const ttl = typeof body.ttl_seconds === 'number' ? body.ttl_seconds : 1_800;
        const linked = await adapter.linkSession(body.storage_state, contextOf(developer.id, ref));
        send(response, 200, {
          merchant,
          linked: true,
          saved_at: new Date(linked.savedAt).toISOString(),
          expires_at: new Date(linked.expiresAt).toISOString(),
        });
        return;
      }
      if (method === 'DELETE') {
        await readBody(request);
        const ref = url.searchParams.get('user_ref');
        if (ref !== null && (ref.length === 0 || ref.length > 200)) {
          throw new CommerceError('invalid_input', 'user_ref must be 1 to 200 characters');
        }
        const removed = (await adapter.unlinkSession?.(contextOf(developer.id, ref))) ?? false;
        send(response, 200, { merchant, linked: false, removed });
        return;
      }
    }

    // Emptying a store's cart. A cart that survives between quotes prices the last
    // basket again, so clearing it is a first-class action rather than a side effect.
    const clearCartMatch = /^\/v1\/carts\/([a-z0-9_-]{1,40})\/clear$/.exec(path);
    if (clearCartMatch && method === 'POST') {
      const merchant = clearCartMatch[1] as string;
      const body = await readBody(request);
      const vendorId = Number(body.vendor_id);
      const opencommerce = merchant === 'opencommerce';
      // A shop cart needs the shop. opencommerce holds one purchase per thread, and
      // clearing it does not have a numeric shop id to name.
      if (!opencommerce && (!Number.isSafeInteger(vendorId) || vendorId <= 0)) {
        throw new CommerceError('invalid_input', 'vendor_id is required: a store cart belongs to one shop');
      }
      const adapter = options.registry.get(merchant);
      if (!adapter.clearCart) {
        throw new CommerceError('merchant_unsupported', `${merchant} has no cart to clear`);
      }
      const ref = userRefOf(body, false);
      const cleared = await viaQueue(merchant, () => adapter.clearCart!(
        contextOf(developer.id, ref),
        Number.isSafeInteger(vendorId) && vendorId > 0 ? vendorId : 0,
      ));
      send(response, 200, {
        merchant,
        ...(opencommerce ? {} : { vendor_id: vendorId }),
        cleared: cleared.cleared,
      });
      return;
    }

    // Sign-in relay and claim: the keyed side of the one-time password handoff.
    if (method === 'POST' && path === '/v1/signin') {
      const body = await readBody(request);
      assertNoChatSecret(body);
      const origin = typeof body.origin === 'string' ? body.origin.trim() : '';
      if (!/^https?:\/\/[^\s/]+/.test(origin) || origin.length > 300) {
        throw new CommerceError('invalid_input', 'origin must be an http(s) origin');
      }
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : origin;
      const kind = body.kind === 'code' ? 'code' : 'password';
      const entry = signin.create({ origin, label, kind, token: randomBytes(16).toString('hex'), at });
      send(response, 200, {
        token: entry.token,
        kind: entry.kind,
        url: `${options.reviewBaseUrl.replace(/\/$/, '')}/signin/${entry.token}`,
        expires_at: new Date(entry.expiresAt).toISOString(),
        instruction: `Send this link as its own message, then wait for the person to say they entered the ${kind === 'code' ? 'code' : 'password'}.`,
      });
      return;
    }

    const signinClaim = /^\/v1\/signin\/([a-f0-9]{32})\/claim$/.exec(path);
    if (signinClaim && method === 'POST') {
      await readBody(request);
      const claimed = signin.claim(signinClaim[1] as string, at);
      if (!claimed) {
        throw new CommerceError('not_found', 'the password has not arrived yet, or this link is spent');
      }
      send(response, 200, { origin: claimed.origin, label: claimed.label, kind: claimed.kind, password: claimed.secret });
      return;
    }


    // Agentcard Vault: the person stores their own card once and we keep only their
    // Agentcard user id, against the person who asked. A deployment can hold more than
    // one person's card; none of them is reachable from another person's ref.
    if (path === '/v1/vault/session' && method === 'POST') {
      const body = await readBody(request);
      const userRefHash = store.userRefHash(userRefOf(body, true) as string, options.userSalt);
      // A ready Crossmint vault is the one that holds the card, so its signed card
      // page is the link the person gets — even when Agentcard credentials are
      // still configured beside it. Agentcard's session page is the fallback for
      // a deployment whose vault is Agentcard.
      const crossmintVault = crossmintVaultOf();
      if (crossmintVault !== null) {
        const link = crossmintCardLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash, now: at });
        send(response, 200, {
          id: `crossmint_${userRefHash.slice(2, 14)}`,
          url: link.url,
          expires_at: link.expires_at,
          test_mode: false,
          instruction: 'Send this link to the person as a message of its own. They add a card in the card vault themselves, or pick one they saved; never ask them for card details here.',
        });
        return;
      }
      if (!options.vaultSessions) throw new CommerceError('merchant_unsupported', 'card storage is not configured');
      const session = await options.vaultSessions.create(userRefHash);
      const expiresAt = Date.parse(session.expires_at);
      await store.rememberVaultSession({
        id: session.id, userRefHash, status: session.status, testMode: session.test_mode,
        createdAt: at, expiresAt: Number.isFinite(expiresAt) ? expiresAt : at + 86_400_000,
      });
      send(response, 200, {
        id: session.id,
        url: session.url,
        poll_interval: session.poll_interval,
        expires_at: session.expires_at,
        test_mode: session.test_mode,
        instruction: 'Send this link to the person as a message of its own. They store the card themselves, with their passkey; never ask them for card details here.',
      });
      return;
    }

    const vaultSessionMatch = /^\/v1\/vault\/session\/(vs_[A-Za-z0-9]{8,})$/.exec(path);
    if (vaultSessionMatch && method === 'GET') {
      if (!options.vaultSessions) throw new CommerceError('merchant_unsupported', 'card storage is not configured');
      const id = vaultSessionMatch[1] as string;
      const owner = await store.vaultSession(id);
      if (!owner) throw new CommerceError('not_found', 'no such vault session');
      // A session the webhook already finished is answered from our own row: asking
      // Agentcard again would only repeat what the event said.
      if (owner.userId) {
        send(response, 200, {
          id, status: 'linked', user_id: owner.userId, linked: true,
          expires_at: new Date(owner.expiresAt).toISOString(), test_mode: owner.testMode,
        });
        return;
      }
      const session = await options.vaultSessions.read(id);
      if (session.user_id) {
        await store.linkVaultUser({ userRefHash: owner.userRefHash, userId: session.user_id, testMode: session.test_mode, at });
        await store.markVaultSessionLinked(id, session.user_id, at);
      }
      send(response, 200, {
        id: session.id, status: session.status, user_id: session.user_id,
        expires_at: session.expires_at, test_mode: session.test_mode,
        linked: Boolean(session.user_id),
      });
      return;
    }

    // Crossmint: the person saves a card in Crossmint's own vault, and the save
    // flow hands us the payment method it created. We file it against the person
    // who asked; the card itself never passes through here.
    const crossmintCardMatch = /^\/v1\/crossmint\/cards$/.exec(path);
    if (crossmintCardMatch && method === 'POST') {
      const body = await readBody(request);
      const userRefHash = store.userRefHash(userRefOf(body, true) as string, options.userSalt);
      // A card is not ready for payment until the person has a passkey: the
      // passkey is what approves every charge and is created from the passkey link.
      if ((await store.stockPasskey(userRefHash)) === null) {
        throw new CommerceError('approval_required', 'the person has no passkey yet: send them their passkey link so they create their passkey, then send the card page link to save the card', {
          next_action: 'create_passkey',
        });
      }
      const paymentMethodId = typeof body.payment_method_id === 'string' ? body.payment_method_id.trim() : '';
      if (!PAYMENT_METHOD_ID.test(paymentMethodId)) {
        throw new CommerceError('invalid_input', 'payment_method_id must be the payment method id the card save flow returned');
      }
      // With an email and country the card is registered for Order Intents here,
      // as its owner; without them the card is only filed, as before. Either way
      // the card has to be one this person's vault actually holds.
      const vault = crossmintVaultOf();
      if (vault !== null) await assertVaultOwnsCard(vault, userRefHash, paymentMethodId);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const countryCode = typeof body.country_code === 'string' ? body.country_code.trim().toUpperCase() : '';
      if (email !== '' || countryCode !== '') {
        if (vault === null) throw new CommerceError('merchant_unsupported', 'the card vault is not configured on this deployment');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CommerceError('invalid_input', 'email must be an email address');
        if (!/^[A-Z]{2}$/.test(countryCode)) throw new CommerceError('invalid_input', 'country_code must be the two-letter country for the card');
        await vault.registerPaymentMethod(userRefHash, paymentMethodId, { email, countryCode });
      }
      const brand = typeof body.brand === 'string' && body.brand.trim() !== '' ? body.brand.trim().toLowerCase().slice(0, 32) : undefined;
      const last4 = typeof body.last4 === 'string' && /^\d{4}$/.test(body.last4.trim()) ? body.last4.trim() : undefined;
      const expMonth = Number(body.expiry_month);
      const expYear = Number(body.expiry_year);
      await store.linkCrossmintCard({
        userRefHash,
        paymentMethodId,
        at,
        ...(email === '' ? {} : { email }),
        ...(countryCode === '' ? {} : { countryCode }),
        ...(brand === undefined ? {} : { brand }),
        ...(last4 === undefined ? {} : { last4 }),
        ...(Number.isInteger(expMonth) && expMonth >= 1 && expMonth <= 12 ? { expMonth } : {}),
        ...(Number.isInteger(expYear) && expYear >= 2000 && expYear <= 2100 ? { expYear } : {}),
      });
      const cards = await store.crossmintCards(userRefHash);
      send(response, 200, {
        linked: true,
        payment_method_id: paymentMethodId,
        cards: cards.map((card) => ({
          payment_method_id: card.paymentMethodId,
          linked_at: new Date(card.linkedAt).toISOString(),
          brand: card.brand,
          last4: card.last4,
          expiry_month: card.expMonth,
          expiry_year: card.expYear,
          default: card.paymentMethodId === paymentMethodId,
        })),
      });
      return;
    }
    if (crossmintCardMatch && method === 'GET') {
      const ref = String(url.searchParams.get('user_ref') ?? '').trim();
      if (ref === '') throw new CommerceError('invalid_input', 'user_ref is required on this endpoint');
      const userRefHash = store.userRefHash(ref, options.userSalt);
      const card = await store.crossmintCard(userRefHash).catch(() => null);
      const cards = await store.crossmintCards(userRefHash).catch(() => []);
      send(response, 200, {
        linked: card !== null,
        ...(card ? { payment_method_id: card.paymentMethodId } : {}),
        cards: cards.map((row) => ({
          payment_method_id: row.paymentMethodId,
          linked_at: new Date(row.linkedAt).toISOString(),
          brand: row.brand,
          last4: row.last4,
          expiry_month: row.expMonth,
          expiry_year: row.expYear,
          default: row.paymentMethodId === card?.paymentMethodId,
        })),
      });
      return;
    }

    if (path === '/v1/identity' && method === 'GET') {
      const ref = String(url.searchParams.get('user_ref') ?? '').trim();
      if (ref.length === 0) throw new CommerceError('invalid_input', "pass user_ref= to read a person's identity check");
      const userRefHash = store.userRefHash(ref, options.userSalt);
      // A card stored a moment ago is known to the vault before the webhook lands.
      // Reading only the stored row is how a just-added card looked like no account.
      const stored = await vaultUserFor(userRefHash, at).catch(() => null);
      const reader = options.registry.has('opencommerce')
        ? (options.registry.get('opencommerce') as { identity?(userId: string): Promise<{ status: string; iframeUrl: string | null; reason: string | null }> }).identity
        : undefined;
      if (!stored || typeof reader !== 'function') {
        send(response, 200, {
          status: 'not_started',
          verification_url: null,
          why: IDENTITY_WHY,
          next_step: identityNextStep('not_started', false),
        });
        return;
      }
      const kyc = await reader.call(options.registry.get('opencommerce'), stored.userId).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'the identity check could not be read';
        const status = error instanceof CommerceError && typeof error.details.status === 'number' ? error.details.status : 0;
        // No verification on file is not a status. A refused read is not "unknown".
        const missing = status === 404 || /not found|no kyc|no verification/i.test(message);
        return {
          status: missing ? 'not_started' : 'unread',
          iframeUrl: null,
          reason: missing ? null : message,
        };
      });
      const status = kyc.status && kyc.status !== 'unknown' ? kyc.status : 'unread';
      const verificationUrl = kyc.iframeUrl ?? null;
      send(response, 200, {
        status,
        verification_url: verificationUrl,
        ...(kyc.reason ? { reason: kyc.reason } : {}),
        why: IDENTITY_WHY,
        next_step: identityNextStep(status, verificationUrl !== null),
      });
      return;
    }

    if (path === '/v1/vault/card' && method === 'GET') {
      const ref = String(url.searchParams.get('user_ref') ?? '').trim();
      if (ref.length === 0) throw new CommerceError('invalid_input', "pass user_ref= to read a person's stored card");
      const userRefHash = store.userRefHash(ref, options.userSalt);
      const stored = await store.vaultUser(userRefHash);
      const limits = limitsLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash, now: at });
      // A ready Crossmint vault is the one that holds the card: the person's own
      // signed Crossmint card page is where they add a card or pick one of the
      // cards they saved, so that is the page_url they get — even when Agentcard
      // credentials are still configured beside it. Agentcard's session page is
      // the fallback for a deployment whose vault is Agentcard.
      const crossmintVault = crossmintVaultOf();
      const crossmintCards = crossmintVault !== null ? await store.crossmintCards(userRefHash).catch(() => []) : [];
      const crossmintDefault = crossmintVault !== null ? await store.crossmintCard(userRefHash).catch(() => null) : null;
      const crossmintCard = crossmintVault !== null
        ? crossmintCardLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash, now: at })
        : null;
      const session = crossmintVault === null && options.vaultSessions
        ? await options.vaultSessions.create(userRefHash).catch(() => null)
        : null;
      if (session !== null) {
        const expiresAt = Date.parse(session.expires_at);
        await store.rememberVaultSession({
          id: session.id, userRefHash, status: session.status, testMode: session.test_mode,
          createdAt: at, expiresAt: Number.isFinite(expiresAt) ? expiresAt : at + 86_400_000,
        });
      }
      const pageUrl = crossmintCard?.url ?? session?.url ?? null;
      const pageExpiresAt = crossmintCard?.expires_at ?? session?.expires_at ?? null;
      const passkey = await store.stockPasskey(userRefHash).catch(() => null);
      const linked = crossmintVault !== null ? crossmintCards.length > 0 : stored !== null;
      send(response, 200, {
        ...(crossmintVault !== null
          ? { linked: crossmintCards.length > 0, user_id: null }
          : stored
            ? { linked: true, user_id: stored.userId, test_mode: stored.testMode, linked_at: new Date(stored.linkedAt).toISOString() }
            : { linked: false, user_id: null }),
        // A card is only ready to pay once the person has the passkey that
        // approves every charge: the card page creates it before saving a card.
        passkey_enrolled: passkey !== null,
        ready: linked && passkey !== null,
        ...(crossmintVault === null
          ? {}
          : {
              vault: 'crossmint',
              cards: await savedCardsFor(store, crossmintVault, userRefHash, crossmintDefault?.paymentMethodId ?? null),
            }),
        // The card's own page, or nothing at all. Bailey's limits page is not a
        // substitute: it moves the transfer and stock sliders, so handing it out for
        // a card purchase lands the person on a page that cannot add their card.
        page_url: pageUrl,
        page_expires_at: pageExpiresAt,
        ...(pageUrl === null
          ? { page_error: 'the vault did not open a card page; ask again in a moment, and use limits_url only for the Bailey limits' }
          : {}),
        limits_url: limits.url,
        limits_expires_at: limits.expires_at,
      });
      return;
    }

    if (method === 'POST' && path === '/v1/search') {
      const body = await readBody(request);
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (query.length === 0 || query.length > 200) throw new CommerceError('invalid_input', 'query is required');
      const asked = typeof body.merchant === 'string' && body.merchant.trim() !== '' ? body.merchant.trim() : '';
      const origin = typeof body.origin === 'string' ? body.origin.trim() : '';
      const destination = typeof body.destination === 'string' ? body.destination.trim() : '';
      const departureDate = typeof body.departure_date === 'string' ? body.departure_date.trim() : '';
      const adults = typeof body.adults === 'number' ? body.adults : undefined;
      const checkIn = typeof body.check_in === 'string' ? body.check_in.trim() : '';
      const checkOut = typeof body.check_out === 'string' ? body.check_out.trim() : '';
      if (origin.length > 40 || destination.length > 40) {
        throw new CommerceError('invalid_input', 'origin and destination must be 40 characters or fewer');
      }
      if (checkIn.length > 10 || checkOut.length > 10) {
        throw new CommerceError('invalid_input', 'check-in and check-out must be dates');
      }
      // A flight, a hotel, and the rest of travel are opencommerce. None of them
      // is mixed into the grocery shelf, and none of them is a Wakanow or Booking.com page.
      const flight = isFlightSearch(asked, query, { origin, destination });
      const hotel = isHotelSearch(asked, query);
      if (flight && hotel) {
        throw new CommerceError('invalid_input', 'that names both a flight and a hotel. Ask which one to book first.');
      }
      if ((flight || hotel) && !options.registry.has('opencommerce')) {
        throw new CommerceError(
          'merchant_blocked',
          flight
            ? 'flights are booked through opencommerce, and that account is not configured on this deployment'
            : 'hotels are booked through opencommerce, and that account is not configured on this deployment',
        );
      }
      // Which shop answers a plain search. Chowdeck is the default: its website API
      // answers a guest and its catalogue is priced against the place the person
      // names. Supermart still answers when asked by name, and still ignores the
      // city, which is why it is no longer what an unqualified search means.
      const preferred = (process.env.SEARCH_MERCHANT ?? '').trim() || 'chowdeck';
      const merchant = flight || hotel ? 'opencommerce' : asked || preferred;
      // Jumia stays out of the rotation until its bot wall is solved: every browser
      // profile we have is challenged, so it answers with a wall rather than a shelf.
      // Set JUMIA_ENABLED=true to put it back in.
      if (merchant === 'jumia' && !jumiaEnabled()) {
        throw new CommerceError('merchant_blocked', 'Jumia is switched off on this deployment while its bot wall is unsolved; searching Chowdeck instead', { merchant: 'chowdeck' });
      }
      const ref = userRefOf(body, false);
      // Where the person is decides which saved address, which branches deliver and
      // what the delivery fee is; a search that assumes Lagos is wrong everywhere else.
      const city = typeof body.city === 'string' ? body.city.trim() : '';
      if (city.length > 80) throw new CommerceError('invalid_input', 'city must be 80 characters or fewer');
      // A street and area is what the store geocodes into somewhere it delivers to;
      // a city alone is an outline it prices nothing against.
      const address = typeof body.address === 'string' ? body.address.trim() : '';
      if (address.length > 200) throw new CommerceError('invalid_input', 'address must be 200 characters or fewer');
      const country = typeof body.country === 'string' ? body.country.trim() : '';
      if (country.length > 60) throw new CommerceError('invalid_input', 'country must be 60 characters or fewer');
      const state = typeof body.state === 'string' ? body.state.trim() : '';
      if (state.length > 80) throw new CommerceError('invalid_input', 'state must be 80 characters or fewer');
      const area = typeof body.area === 'string' ? body.area.trim() : '';
      if (area.length > 120) throw new CommerceError('invalid_input', 'area must be 120 characters or fewer');
      // The person's location is remembered per salted user hash, so a later search
      // does not ask again. What they pass now wins over what was saved.
      const userHash = ref ? store.userRefHash(ref, options.userSalt) : null;
      const saved = userHash ? await store.userLocation(userHash).catch(() => null) : null;
      if (userHash && (country !== '' || city !== '' || state !== '' || area !== '' || address !== '')) {
        await store
          .saveUserLocation({
            userRefHash: userHash,
            location: {
              ...(country !== '' ? { country } : {}),
              ...(city !== '' ? { city } : {}),
              ...(state !== '' ? { state } : {}),
              ...(area !== '' ? { area } : {}),
              ...(address !== '' ? { address } : {}),
            },
            at,
          })
          .catch(() => undefined);
      }
      const where = {
        country: country || saved?.country || '',
        city: city || saved?.city || '',
        state: state || saved?.state || '',
        area: area || saved?.area || '',
        address: address || saved?.address || '',
      };
      const countryCode = countryCodeOf(where.country);
      const outsideNigeria = countryCode !== '' && countryCode !== 'NG';
      const currency = currencyOf(countryCode);
      // A search without a location would have to guess Lagos, and a guess is wrong
      // everywhere else. Ask once, remember the answer, and never run unlocalized.
      if (!flight && !hotel) {
        if (where.city === '' && where.country === '') {
          if (ref) report(developer.id, client, ref, 'search', merchant, null, null);
          send(response, 200, {
            items: [],
            cached: false,
            merchant,
            location_required: true,
            missing: ['location'],
            ask: 'Where are you located (city and country, plus street/area if you want local delivery)?',
            next_step:
              'Ask the person where they are located — city and country, plus their street and area if they want local delivery — then call search again with city, country and address. Do not assume Lagos or any other city.',
          });
          return;
        }
        if (outsideNigeria && NIGERIAN_SHELVES.has(asked)) {
          throw new CommerceError(
            'merchant_blocked',
            `${asked} delivers in Nigeria only, and the person's location is outside Nigeria; search the global shelf instead`,
            { merchant: 'crossmint' },
          );
        }
        // The local shelves deliver inside Nigeria, so a city is needed before they
        // run; a global-only search needs no city.
        const localAsked = asked === '' || NIGERIAN_SHELVES.has(asked);
        if (localAsked && !outsideNigeria && where.city === '') {
          if (ref) report(developer.id, client, ref, 'search', merchant, null, null);
          send(response, 200, {
            items: [],
            cached: false,
            merchant,
            location_required: true,
            missing: ['city'],
            ask: 'Which city are you in?',
            next_step: 'Ask which city the person is in, then call search again with city. Do not assume Lagos or any other city.',
          });
          return;
        }
      }
      if (merchant === 'supermart' && !outsideNigeria) {
        const result = await searchSupermart(query, typeof body.limit === 'number' ? body.limit : 10);
        if (ref) report(developer.id, client, ref, 'search', merchant, null, null);
        send(response, 200, {
          items: result.items.map((item) => ({
            id: item.id, merchant: item.merchant, title: item.title,
            price: asAmount(item.price), image: item.image, url: item.url,
          })),
          cached: result.cached,
          merchant,
          ...(result.note
            ? { note: result.note }
            : result.items.length === 0
              ? { note: 'the store matched nothing for that query; its search reads product names, so try a product word (rice, milk, tomatoes) or another store' }
              : {}),
        });
        return;
      }
      // The location travels with every shelf: the local ones deliver to it, and the
      // global ones use the country and currency so offers match where they are.
      const context = contextOf(developer.id, ref, where.city, 'desktop', {
        ...(countryCode ? { country: countryCode } : {}),
        ...(currency ? { currency } : {}),
        ...(where.address ? { address: where.address } : {}),
      });
      const searchInput = {
        query: flight || hotel
          ? travelAsk({ query, origin, destination, departureDate, adults, city, checkIn, checkOut })
          : query,
        category: typeof body.category === 'string' ? body.category : undefined,
        limit: typeof body.limit === 'number' ? body.limit : 10,
        ...(where.address !== '' ? { address: where.address } : {}),
        ...(origin !== '' ? { origin } : {}),
        ...(destination !== '' ? { destination } : {}),
        ...(departureDate !== '' ? { departureDate } : {}),
        ...(adults !== undefined ? { adults } : {}),
        ...(checkIn !== '' ? { checkIn } : {}),
        ...(checkOut !== '' ? { checkOut } : {}),
      };
      // A plain search asks both shelves at once: the shop that delivers to this
      // person, and the global stores. Both start together, so a search takes the
      // slower of the two rather than the sum; the global one gets a budget,
      // because it is a shopping call that runs 25–40s and nobody should wait that
      // long to see rice. When the Crossmint vault is ready, the global shelf is
      // quoted through Crossmint Agent Checkouts: the catalogue is opencommerce's
      // or Channel3's, the checkout is Crossmint's.
      // Channel3 is the discovery shelf the global answer now comes from: it runs
      // through the Crossmint adapter's catalogue, so its items are crossmint:
      // links. opencommerce stays the far shelf only when neither is set up.
      const farMerchant = options.registry.has('crossmint') && (crossmintVaultOf() !== null || options.registry.has('channel3'))
        ? 'crossmint'
        : options.registry.has('opencommerce')
          ? 'opencommerce'
          : null;
      if (asked === '' && merchant !== 'opencommerce' && farMerchant !== null) {
        const startedAt = Date.now();
        const shelfRaw = Number(process.env.COMMERCE_SEARCH_SHELF_SECONDS ?? process.env.COMMERCE_OPENCOMMERCE_SEARCH_SECONDS ?? 15) * 1000;
        const shelfBudget = Number.isFinite(shelfRaw) && shelfRaw > 0 ? shelfRaw : 15_000;
        const overallRaw = Number(process.env.COMMERCE_SEARCH_SECONDS ?? 25) * 1000;
        const overallBudget = Number.isFinite(overallRaw) && overallRaw > 0 ? overallRaw : 25_000;
        // The discovery catalogues (Channel3, Shopify's Global Catalog) are plain
        // HTTP reads, so they are not queued: a Crossmint quote still running must
        // not hold a search behind it.
        const farWork = farMerchant === 'crossmint' && (options.registry.has('channel3') || options.registry.has('shopify'))
          ? options.registry.get(farMerchant).search(searchInput, context)
          : viaQueue(farMerchant, () => options.registry.get(farMerchant).search(searchInput, context));
        const ratePromise = ngnPerUsd();
        // A person outside Nigeria is not shown the Nigerian shelves: their local
        // shelf is the global one.
        const localWork = outsideNigeria
          ? Promise.resolve(null)
          : viaQueue(merchant, () => options.registry.get(merchant).search(searchInput, context));
        // Each shelf gets its own budget and the whole search gets an overall one:
        // a slow shop is reported as failed and timed out instead of holding the
        // answer, and the other shelf's results still come back.
        const shelves = Promise.all([
          outsideNigeria ? Promise.resolve({ ok: true as const, value: null }) : withinShelf(localWork, shelfBudget),
          withinShelf(farWork, shelfBudget),
        ]).then(([local, far]) => ({ local, far }));
        const settled = await Promise.race([
          shelves,
          new Promise<null>((resolve) => {
            const timer = setTimeout(() => resolve(null), overallBudget);
            timer.unref?.();
          }),
        ]);
        const localSettled = settled?.local ?? { ok: false as const, timedOut: true };
        const farSettled = settled?.far ?? { ok: false as const, timedOut: true };
        const local = localSettled.ok ? localSettled.value : null;
        const far = farSettled;
        // The local shelf states the money the person actually spends, so its
        // currency is what the global shelf is converted into. The store's own
        // number travels beside it, so nothing is hidden by the conversion.
        const localCurrency = local?.items[0]?.price.currency ?? (currency || 'NGN');
        const rateRead = await within(ratePromise, Math.max(500, overallBudget - (Date.now() - startedAt)));
        const rate = rateRead.ok ? rateRead.value : NaN;
        const priced = (item: SearchItem): { item: SearchItem; original?: Money } => {
          if (item.price.currency !== 'USD' || localCurrency !== 'NGN' || !Number.isFinite(rate) || rate <= 0) {
            return { item };
          }
          return {
            item: { ...item, price: { currency: 'NGN', units: Math.round(item.price.units * rate) } },
            original: item.price,
          };
        };
        const merged: Array<{ item: SearchItem; original?: Money }> = [
          ...(local?.items ?? []).map((item) => ({ item })),
          ...(far.ok ? far.value.items.map(priced) : []),
        ];
        const answeredBy = outsideNigeria ? farMerchant : merchant;
        if (ref) report(developer.id, client, ref, 'search', answeredBy, null, null);
        send(response, 200, {
          items: merged.map(({ item, original }) => ({
            id: item.id,
            merchant: item.merchant,
            title: item.title,
            price: asAmount(item.price),
            ...(original === undefined ? {} : { price_original: asAmount(original) }),
            image: item.image,
            url: item.url,
          })),
          cached: (local?.cached ?? false) || (far.ok ? far.value.cached : false),
          merchant: answeredBy,
          sources: [
            ...(outsideNigeria
              ? []
              : [{
                  merchant,
                  count: local?.items.length ?? 0,
                  ...(localSettled.ok
                    ? {}
                    : {
                        failed: true,
                        ...(localSettled.timedOut ? { timed_out: true } : {}),
                        ...(localSettled.reason ? { reason: localSettled.reason } : {}),
                      }),
                }]),
            {
              merchant: farMerchant,
              count: far.ok ? far.value.items.length : 0,
              ...(far.ok
                ? {}
                : {
                    failed: true,
                    ...(far.timedOut ? { timed_out: true } : {}),
                    ...(far.reason ? { reason: far.reason } : {}),
                  }),
            },
          ],
          // An empty list used to say the query matched nothing, which hid a
          // shelf that refused (no connection, no address in the city, the
          // store's own error). The refusal is the answer.
          ...(merged.length === 0
            ? {
                note: [localSettled.ok || outsideNigeria ? null : localSettled.reason, far.ok ? null : far.reason]
                  .filter((line): line is string => typeof line === 'string' && line !== '')
                  .join('; ') || 'neither shelf matched that query; try a product word (rice, milk, tomatoes) or name the store',
              }
            : {}),
        });
        return;
      }
      const result = await viaQueue(merchant, () => options.registry.get(merchant).search(searchInput, context));
      if (ref) report(developer.id, client, ref, 'search', merchant, null, null);
      // The person spends the money of where they are: a shelf priced in dollars
      // is shown in naira only for a person in Nigeria (or with no country known),
      // with the store's own price beside it. Outside Nigeria the store's own
      // currency stands.
      const convertToNaira = !outsideNigeria && (currency === '' || currency === 'NGN');
      const rate = convertToNaira ? await ngnPerUsd() : NaN;
      send(response, 200, {
        items: result.items.map((item) => {
          const local = convertToNaira ? nairaAt(item.price, rate) : null;
          return {
            id: item.id,
            merchant: item.merchant,
            title: item.title,
            price: asAmount(local ?? item.price),
            ...(local === null ? {} : { price_original: asAmount(item.price) }),
            image: item.image,
            url: item.url,
          };
        }),
        cached: result.cached,
        merchant,
        ...(flight ? { travel: true } : {}),
        ...(hotel ? { hotel: true } : {}),
        ...(result.note
          ? { note: result.note }
          : result.items.length === 0
            ? { note: 'the store matched nothing for that query; its search reads product names, so try a product word (rice, milk, tomatoes) or another store' }
            : flight
              ? { note: FLIGHT_NOTE }
              : hotel
                ? { note: HOTEL_NOTE }
                : {}),
      });
      return;
    }

    if (method === 'GET' && path.startsWith('/v1/items/')) {
      const id = decodeURIComponent(path.slice('/v1/items/'.length));
      const detail = await (async () => {
        const merchant = merchantOf(id);
        try {
          return await options.registry.get(merchant).item(id, contextOf(developer.id, null));
        } catch (error) {
          // A crossmint: link is read for its variants by the shelf it came from
          // (Channel3); Crossmint itself prices the link at quote time.
          if (merchant === 'crossmint' && options.registry.has('channel3')) {
            return await options.registry.get('channel3').item(id, contextOf(developer.id, null));
          }
          throw error;
        }
      })();
      send(response, 200, {
        id: detail.id,
        merchant: detail.merchant,
        title: detail.title,
        price: asAmount(detail.price),
        image: detail.image,
        url: detail.url,
        variants: detail.variants.map((variant) => ({
          id: variant.id,
          title: variant.title,
          price: asAmount(variant.price),
          available: variant.available,
        })),
        add_ons: detail.addOns.map((addOn) => ({ id: addOn.id, title: addOn.title, price: asAmount(addOn.price) })),
      });
      return;
    }

    if (method === 'POST' && path === '/v1/quote') {
      const body = await readBody(request);
      // A password, PIN, one-time code, card or BVN never travels through the
      // quote's answers either: the person types those on the store's own page.
      assertNoChatSecret(body);
      const itemId = typeof body.item_id === 'string' ? body.item_id : '';
      // A basket names its lines instead of one item; the first line is the item the
      // quote is filed under, and every line is priced by the store's own checkout.
      const items = Array.isArray(body.items)
        ? body.items.flatMap((entry) => {
            const row = (typeof entry === 'object' && entry !== null ? entry : {}) as { item_id?: unknown; quantity?: unknown };
            const id = typeof row.item_id === 'string' ? row.item_id.trim() : '';
            if (id === '') return [];
            return [{ itemId: id, quantity: typeof row.quantity === 'number' ? row.quantity : 1 }];
          })
        : [];
      const first = items[0]?.itemId ?? itemId;
      if (!first) throw new CommerceError('invalid_input', 'item_id is required, or items for a basket');
      const asked: OrderMode = body.mode === 'browser' ? 'browser' : 'handoff';
      const delivery = deliveryOf(body);
      const traveler = travelerOf(body);
      const guest = guestOf(body);
      const showing = showingOf(body);
      // A store that asks its own checkout questions takes the person's answers by
      // field key; anything that is not a string is dropped rather than guessed.
      const answers = body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
        ? Object.fromEntries(
            Object.entries(body.answers as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0].trim() !== '',
            ),
          )
        : undefined;
      const ref = userRefOf(body, false);
      bindCaller(request, ref);
      const runId = typeof body.run_id === 'string' && body.run_id.trim() !== '' ? body.run_id.trim() : undefined;
      // A searched item from a store we reach through the browser answers with its
      // own page's price: the id a search returns is the id a quote takes, so a
      // caller never has to translate one into the other.
      const quoted: QuoteTerms | { pending: true; run_id: string; status: string; next_step: string } = isSupermartItemId(itemId)
        ? await (options.supermartQuote ?? supermartQuote)({
            provider: options.provider ?? null,
            userId: developer.id,
            itemId,
            quantity: typeof body.quantity === 'number' ? body.quantity : 1,
            delivery,
            ...(delivery.type === 'address' ? { city: delivery.address.city } : {}),
            now: at,
          })
        : await (async () => {
            const merchant = merchantOf(itemId);
            const adapter = options.registry.get(merchant);
            // A store that cannot hand off is quoted on its own website instead of
            // being refused: the caller asked for a price, not for a rail.
            const mode: OrderMode = asked === 'handoff' && !adapter.modes.includes('handoff') ? 'browser' : asked;
            if (!adapter.modes.includes(mode)) {
              throw new CommerceError('merchant_unsupported', `${merchant} does not support ${mode} mode`);
            }
            if (items.length > 1 && adapter.baskets !== true) {
              throw new CommerceError('merchant_unsupported', `${merchant} quotes one item at a time`);
            }
            try {
              return await viaQueue(merchant, () => adapter.quote(
                {
                  itemId: first,
                  quantity: typeof body.quantity === 'number' ? body.quantity : 1,
                  ...(items.length > 1 ? { items } : {}),
                  delivery,
                  ...(traveler === undefined ? {} : { traveler }),
                  ...(guest === undefined ? {} : { guest }),
                  ...(showing === undefined ? {} : { showing }),
                  mode,
                  ...(typeof body.payment_method === 'string' && body.payment_method.trim() !== ''
                    ? { paymentMethod: body.payment_method.trim() }
                    : {}),
                  ...(answers !== undefined && Object.keys(answers).length > 0 ? { answers } : {}),
                  ...(typeof body.special_requests === 'string' ? { requests: body.special_requests } : {}),
                  ...(runId === undefined ? {} : { runId }),
                },
                contextOf(developer.id, ref, delivery.type === 'address' ? delivery.address.city : undefined),
              ));
            } catch (error) {
              // A checkout still preparing is a wait, not a failure: the run stays
              // where it is and the caller reads it again by quoting the same item
              // and delivery (or passing its run_id).
              if (error instanceof CommerceError && error.details.pending === true && typeof error.details.run_id === 'string') {
                return {
                  pending: true as const,
                  run_id: error.details.run_id,
                  status: typeof error.details.status === 'string' ? error.details.status : 'running',
                  next_step: typeof error.details.next_step === 'string'
                    ? error.details.next_step
                    : 'The store is still preparing this checkout. Call quote again with the same item and delivery (or pass run_id) to continue reading the same checkout; do not start a new one.',
                };
              }
              throw error;
            }
          })();
      if ('pending' in quoted) {
        send(response, 200, {
          pending: true,
          run_id: quoted.run_id,
          status: quoted.status,
          next_step: quoted.next_step,
        });
        return;
      }
      const terms: QuoteTerms = quoted;
      const quoteId = `qte_${hashTerms({ itemId: first, quantity: terms.quantity, mode: terms.mode, total: terms.total, at }).slice(0, 24)}`;
      await store.rememberQuote(developer.id, quoteId, terms, at);
      if (ref) report(developer.id, client, ref, 'quote', terms.merchant, terms.total, null);
      // What the person can choose between, named for who pays rather than for the
      // code path, plus a line an agent can send verbatim.
      const modes = options.registry.list().find((entry) => entry.id === terms.merchant)?.modes ?? [terms.mode];
      // A store abroad prices in dollars; the person spends naira, so the same
      // total is stated in naira beside it at the market rate.
      const rate = terms.total.currency === 'USD' ? await ngnPerUsd() : null;
      const totalLocal = rate === null ? null : nairaAt(terms.total, rate);
      send(response, 200, {
        quote_id: quoteId,
        merchant: terms.merchant,
        title: terms.title,
        quantity: terms.quantity,
        unit_price: asAmount(terms.unitPrice),
        subtotal: asAmount(terms.subtotal),
        fees: {
          delivery: asAmount(terms.fees.delivery),
          service: asAmount(terms.fees.service),
          other: terms.fees.other.map((fee) => asAmount(fee)),
        },
        delivery: terms.delivery.summary,
        total: asAmount(terms.total),
        ...(totalLocal === null || rate === null
          ? {}
          : { total_local: asAmount(totalLocal), fx_rate: rate }),
        total_is_final: terms.totalIsFinal,
        payment_method: terms.paymentMethod,
        mode: terms.mode,
        payment_modes: paymentModeChoices(terms.merchant, modes, { genesis: isGenesisTerms(terms) }),
        say_this: paymentModesLine(terms.merchant, modes, { genesis: isGenesisTerms(terms), card: terms.paymentMethod === 'card' && !isGenesisTerms(terms) }),
        paying: paymentModeStatement(terms.merchant, terms.mode, { genesis: isGenesisTerms(terms), card: terms.paymentMethod === 'card' && !isGenesisTerms(terms) }),
        expires_at: new Date(terms.expiresAt).toISOString(),
      });
      return;
    }

    if (method === 'POST' && path === '/v1/orders') {
      const body = await readBody(request);
      const quoteId = typeof body.quote_id === 'string' ? body.quote_id : '';
      if (!quoteId) throw new CommerceError('invalid_input', 'quote_id is required');
      const idempotencyKey = String(body.idempotency_key ?? request.headers['idempotency-key'] ?? '');
      const maxSpendRaw = body.max_spend as Record<string, unknown> | undefined;
      if (!maxSpendRaw || typeof maxSpendRaw.amount !== 'string' || typeof maxSpendRaw.currency !== 'string') {
        throw new CommerceError('invalid_input', 'max_spend { amount, currency } is required');
      }
      const maxSpend = parseMoney(maxSpendRaw.amount, maxSpendRaw.currency as Currency);
      const terms: QuoteTerms = await store.quote(developer.id, quoteId, at);
      // A caller that names no mode follows the quote it is paying for, rather than
      // being told the two disagree.
      const mode: OrderMode = body.mode === 'browser' ? 'browser' : body.mode === 'handoff' ? 'handoff' : terms.mode;
      if (mode !== terms.mode) {
        throw new CommerceError('approval_changed', 'the mode no longer matches the quote; prepare a fresh quote');
      }
      // A store that cannot pay this mode is refused before an order exists.
      // Konga and Jumia in browser mode otherwise become an awaiting_user order
      // with no approval link and no page the person can pay on.
      if (options.registry.has(terms.merchant) && !options.registry.get(terms.merchant).modes.includes(mode)) {
        throw new CommerceError('merchant_unsupported', `${terms.merchant} does not support ${mode} mode; prepare a fresh quote`);
      }
      if ((terms.merchant === 'konga' || terms.merchant === 'jumia') && mode !== 'handoff') {
        throw new CommerceError('merchant_unsupported', `${terms.merchant} is paid on its own page; quote in handoff mode instead of creating an order that cannot be paid`);
      }
      const ref = userRefOf(body, true) as string;
      bindCaller(request, ref);
      const userRefHash = store.userRefHash(ref, options.userSalt);
      const termsHash = hashTerms(terms);
      // A repeat grant is the person's own passkey permission for this exact item
      // and ceiling. It covers the approval and nothing else: the caps still hold,
      // and a grant that does not match this quote is refused rather than stretched.
      const grantId = typeof body.repeat_grant_id === 'string' && body.repeat_grant_id.trim() !== '' ? body.repeat_grant_id.trim() : null;
      let grant: RepeatGrant | null = null;
      if (grantId !== null) {
        const found = await store.repeatGrant(grantId).catch(() => null);
        if (found === null || found.userRefHash !== userRefHash) {
          throw new CommerceError('not_found', 'no such repeat grant for this person');
        }
        if (found.status !== 'active') {
          throw new CommerceError('approval_required', 'this repeat grant is not active; the person has not approved it with their passkey', {
            grant_id: found.id,
            status: found.status,
          });
        }
        if (found.expiresAt <= at) {
          throw new CommerceError('approval_required', 'this repeat grant has expired; ask the person to approve a fresh one', { grant_id: found.id });
        }
        if (found.runsUsed >= found.maxRuns) {
          throw new CommerceError('approval_required', 'this repeat grant has no orders left; ask the person to approve a fresh one', { grant_id: found.id });
        }
        const granted = `${formatMoney({ currency: found.currency as Currency, units: found.maxPerOrderUnits })} ${found.currency}`;
        const mismatch = found.merchant !== terms.merchant
          ? `the grant is for ${found.merchant}, not ${terms.merchant}`
          : found.itemId !== terms.itemId
            ? 'the grant is for a different item'
            : terms.quantity > found.quantity
              ? `the grant covers up to ${found.quantity} of that item, not ${terms.quantity}`
              : terms.total.currency !== found.currency
                ? `the grant is in ${found.currency}, the quote in ${terms.total.currency}`
                : terms.total.units > found.maxPerOrderUnits
                  ? `the quote total is above the ${granted} per order the person granted`
                  : null;
        if (mismatch !== null) {
          throw new CommerceError('approval_changed', `this order is outside the repeat grant: ${mismatch}; ask the person to approve this order instead`, {
            grant_id: found.id,
          });
        }
        grant = found;
      }
      const placeContext = contextOf(
        developer.id,
        ref,
        terms.delivery.summary,
        body.device === 'mobile' ? 'mobile' : 'desktop',
      );
      const orderCaps = await capsFor(userRefHash);
      // A cinema takes payment on its own page: the card is filled there by the
      // vault, or the account details that page states are handed to the person.
      const selfPays = options.registry.has(terms.merchant) && options.registry.get(terms.merchant).selfPays === true;
      const created = await store.createOrder(
        {
          developerId: developer.id,
          merchant: terms.merchant,
          quoteId,
          termsHash,
          title: terms.title,
          quantity: terms.quantity,
          total: terms.total,
          maxSpend,
          userRefHash,
          idempotencyKey,
          city: placeContext.city,
          device: placeContext.device,
          selfPays,
        },
        orderCaps,
        at,
        await ngnPerUsd(),
      );
      let stored = created.status === 'quoted'
        ? await store.recordEvent(developer.id, created.id, { type: 'approval_opened', actor: 'system' }, { now: at })
        : created;
      if (grant !== null && created.status === 'quoted') {
        // The grant's passkey approval is the consent for this order, bound to the
        // order's own terms so nothing else can be paid under it. Using the grant
        // counts the run; if it has just run out, the order fails rather than stands.
        try {
          await store.useRepeatGrant(grant.id, at);
        } catch (error) {
          await store.recordEvent(developer.id, created.id, { type: 'failed', actor: 'system' }, { now: at, reason: error instanceof Error ? error.message : 'the repeat grant could not be used' }).catch(() => undefined);
          throw error;
        }
        stored = await store.recordEvent(developer.id, created.id, { type: 'approval_verified', actor: 'human' }, {
          now: at,
          approval: { challengeId: `grant_${grant.id}`, verifiedAt: grant.approvedAt ?? at, termsHash },
        });
      }
      const usedGrant = grant === null ? null : await store.repeatGrant(grant.id);
      // The vault's own passkey approval is the consent when it has one; the
      // issued-card vault has none, so a cinema card order is handed to the
      // cinema's own payment page for the person to pay there.
      const vaultOwnApproval = options.vault?.enabled === true && options.vault.id === 'sapiom';
      // A cinema that hands its own payment page to the person opens no approval
      // page of ours: the person pays on the cinema's page, not with the vault.
      const handsOff = selfPays && options.registry.get(terms.merchant).handsOff?.(terms) === true;
      // Jumia and Konga are paid by the person on the store's own page: the cart is
      // filled in their session and they log in and pay there. No approval page of
      // ours stands in front of it.
      const storeHandoff = terms.paymentMethod === 'merchant_checkout' || stored.merchant === 'konga' || stored.merchant === 'jumia';
      // Genesis and a store cart handoff are paid by the person on the store's
      // own page. Bailey charges nothing, so a passkey adds nothing.
      const personPaysThere = storeHandoff || isGenesisTerms(terms);
      // A card is charged only after the person approved this exact order with
      // their passkey. A repeat grant is that approval already given, so it needs
      // no link of its own.
      const orderApproval = personPaysThere || usedGrant !== null ? null : await pendingOrderApproval(stored, originOf(request));
      report(developer.id, client, ref, 'order_created', stored.merchant, stored.total, stored.id);
      report(developer.id, client, ref, 'approval_opened', stored.merchant, stored.total, stored.id);
      notify(stored);
      send(response, 201, {
        ...orderView(stored, await cardApprovalNeeded(stored)),
        payment_method: terms.paymentMethod,
        paying: paymentModeStatement(stored.merchant, mode, { genesis: isGenesisTerms(terms), card: terms.paymentMethod === 'card' && !isGenesisTerms(terms) }),
        ...(usedGrant === null
          ? {}
          : { repeat_grant: grantView(usedGrant, at) }),
        ...(orderApproval === null ? {} : { approval_url: orderApproval.url, approval_expires_at: orderApproval.expires_at }),
        // A card order waits on the person's own passkey over this exact order and
        // total before the card can be charged; the vault's approval only covers
        // the card itself. A repeat grant is the person's passkey approval already
        // given for this order, so it needs no link.
        ...(orderApproval !== null
          ? {
              next_step: selfPays
                ? 'Send this approval link to the person as a message of its own: they confirm this cinema booking with their passkey (Face ID or fingerprint), and nothing is charged before they do. Once they say they approved, call POST /v1/orders/:id/pay-card with this order id to pay it.'
                : 'Send this approval link to the person as a message of its own: they confirm this order and its total with their passkey (Face ID or fingerprint), and nothing is charged before they do. Once they say they approved, call POST /v1/orders/:id/pay-vault with this order id to pay it.',
            }
          : selfPays
          ? handsOff
            ? {
                next_step: 'No passkey and no approval page: call POST /v1/orders/:id/pay-card. It returns Genesis\'s own booking page for this showing as payment_url, with the showtime, ticket type and total. Send that link to the person as a message of its own; they pick seats and pay on Genesis\'s own page. Nothing is paid until they do.',
              }
            : terms.paymentMethod === 'account'
            ? {
                next_step: 'No approval page is opened for this cinema: the person pays the bank account the cinema payment page states. Call POST /v1/orders/:id/place-transfer: it creates the booking and returns those bank details. Send those to the person; never send the payment page link.',
              }
            : vaultOwnApproval
              ? {
                  next_step: 'No approval page of ours is opened for this cinema: the person already approved this order with their passkey. Call POST /v1/orders/:id/pay-card: it creates the booking and fills the vault card into Nomba. Do not send a second Crossmint verification link. If the encrypted card cannot be filled, the result says why and nothing is charged.',
                }
              : {
                  next_step: 'No approval page is opened for this cinema: call POST /v1/orders/:id/pay-card to create the booking and get the cinema\'s payment page link. Send that link to the person as a message of its own; they confirm and pay there by card or bank transfer. Nothing is paid until they do.',
                }
          : usedGrant !== null
            ? {
                next_step: terms.paymentMethod === 'vaulted_card'
                  ? 'The person\'s repeat grant covers this order, so no approval link is needed: call POST /v1/orders/:id/pay-vault to pay it with the vault card.'
                  : 'The person\'s repeat grant covers this order, so no approval link is needed: call POST /v1/orders/:id/place to place it.',
              }
            : storeHandoff
              ? {
                  next_step: 'No approval page is opened for this store: call POST /v1/orders/:id/place to fill the cart in the person\'s session and get the cart link. Send that link to the person as a message of its own; they log in and pay on the store\'s own page. Nothing is paid until they do.',
                }
              : terms.paymentMethod === 'vaulted_card'
                ? {
                    next_step: 'The vault card pays this order and the vault approves it: call POST /v1/orders/:id/pay-vault, which drives the store and returns the vault\'s own approval link. Send that link to the person; nothing is charged before they approve it there.',
                  }
                : {
                    next_step: 'No approval page is opened for this order: call POST /v1/orders/:id/place to place it. The person pays from their own account or on the provider\'s own page; nothing is charged before they do.',
                  }),
      });
      return;
    }

    // Repeat-buy grants: the agent asks, the person grants with their passkey on
    // the link this answers with, and no API key can approve one.
    if (method === 'POST' && path === '/v1/repeat-grants') {
      const body = await readBody(request);
      const ref = userRefOf(body, true) as string;
      const userRefHash = store.userRefHash(ref, options.userSalt);
      const asked = readGrantRequest(body);
      if (!options.registry.has(asked.merchant)) {
        throw new CommerceError('invalid_input', `this deployment has no merchant named ${asked.merchant}`, {
          merchants: options.registry.list().map((adapter) => adapter.id),
        });
      }
      if (merchantOf(asked.itemId) !== asked.merchant) {
        throw new CommerceError('invalid_input', `item_id does not belong to ${asked.merchant}`);
      }
      const expiresAt = at + asked.expiresInDays * 86_400_000;
      const terms = grantTerms({
        merchant: asked.merchant,
        itemId: asked.itemId,
        title: asked.title,
        quantity: asked.quantity,
        maxPerOrderUnits: asked.maxPerOrder.units,
        currency: asked.maxPerOrder.currency,
        maxRuns: asked.maxRuns,
        expiresAt,
      });
      const termsHash = grantTermsHash(terms);
      const grant = await store.createRepeatGrant({
        userRefHash,
        merchant: asked.merchant,
        itemId: asked.itemId,
        title: asked.title,
        quantity: asked.quantity,
        maxPerOrderUnits: asked.maxPerOrder.units,
        currency: asked.maxPerOrder.currency,
        maxRuns: asked.maxRuns,
        termsHash,
        expiresAt,
        now: at,
      });
      const link = grantLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash, grantId: grant.id, now: at });
      send(response, 201, {
        ...grantView(grant, at),
        terms,
        terms_hash: termsHash,
        approval_url: link.url,
        link_expires_at: link.expires_at,
        next_step: 'Send this link to the person as a message of its own. Nothing repeats until they approve these exact terms with their passkey on it; the agent cannot approve it and no one else can grant it. Once it is active, buy with repeat_grant_id to place a repeat order without asking again.',
      });
      return;
    }

    if (method === 'GET' && path === '/v1/repeat-grants') {
      const ref = String(url.searchParams.get('user_ref') ?? '').trim();
      if (ref.length === 0) throw new CommerceError('invalid_input', 'pass user_ref= to list a person\'s repeat grants');
      const grants = await store.repeatGrants(store.userRefHash(ref, options.userSalt));
      send(response, 200, {
        grants: grants.map((grant) => grantView(grant, at)),
        note: 'A grant is active only after the person approved it with their passkey; the agent can ask for one and use it, never approve it.',
      });
      return;
    }

    const revokeGrantMatch = /^\/v1\/repeat-grants\/(rgr_[0-9a-f]{24})\/revoke$/.exec(path);
    if (revokeGrantMatch && method === 'POST') {
      const body = await readBody(request);
      const ref = userRefOf(body, true) as string;
      const grant = await store.repeatGrant(revokeGrantMatch[1] as string).catch(() => null);
      if (grant === null || grant.userRefHash !== store.userRefHash(ref, options.userSalt)) {
        throw new CommerceError('not_found', 'no such repeat grant for this person');
      }
      const revoked = await store.revokeRepeatGrant(grant.id, at);
      send(response, 200, { ...grantView(revoked, at), revoked: true, next_step: 'The grant no longer covers any order; the agent must ask the person again.' });
      return;
    }

    // The one page where a person adds a card and its budget. Nothing buys until
    // this has been through, so the answer is a link and not an error.
    if (path === '/v1/cards/setup-link' && method === 'POST') {
      const body = await readBody(request);
      const payments = options.payments;
      if (!payments) throw new CommerceError('rail_unavailable', 'this deployment has no card vault, so no card can be added');
      const email = typeof body.email === 'string' && body.email.trim() !== '' ? body.email.trim() : undefined;
      const minutes = typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : undefined;
      const budget = body.budget as Record<string, unknown> | undefined;
      const value = typeof budget?.value === 'string' ? budget.value : undefined;
      const currency = typeof budget?.currency === 'string' ? budget.currency : undefined;
      if ((value === undefined) !== (currency === undefined)) {
        throw new CommerceError('invalid_input', 'a budget is an amount and a currency together');
      }
      const link = await payments.setupLink({
        ...(email ? { email } : {}),
        ...(minutes !== undefined ? { minutes } : {}),
        ...(value !== undefined && currency !== undefined ? { budget: { value, currency } } : {}),
      });
      send(response, 201, { setup_url: link.url, expires_in_minutes: minutes ?? 30 });
      return;
    }

    const transactionMatch = /^\/v1\/purchases\/([0-9a-zA-Z_-]{4,64})$/.exec(path);
    if (transactionMatch && method === 'GET') {
      const payments = options.payments;
      if (!payments) throw new CommerceError('rail_unavailable', 'this deployment has no card vault, so there is no purchase to read');
      const found = await payments.transaction(transactionMatch[1] as string);
      send(response, 200, {
        transaction: {
          id: found.transactionId,
          step: found.step,
          next_action: found.nextAction,
          ...(found.approvalUrl ? { approval_url: found.approvalUrl } : {}),
          ...(found.order ? { order: found.order } : {}),
          ...(found.total ? { total: found.total } : {}),
        },
        placed: found.order?.outcome === 'confirmed',
      });
      return;
    }

    if (path === '/v1/cards/link' && method === 'POST') {
      const vault = options.vault;
      if (!vault || !vault.enabled || !vault.reveal) {
        throw new CommerceError('rail_unavailable', 'the card vault is off, so there is no card to show');
      }
      const cardId = vault.latest ? await vault.latest() : null;
      if (!cardId) throw new CommerceError('not_found', 'no issued card to show yet');
      const link = await vault.reveal(cardId);
      send(response, 200, { card_id: cardId, reveal_url: link.url, expires_at: link.expiresAt });
      return;
    }

    const cardLinkMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/card-link$/.exec(path);
    if (cardLinkMatch && method === 'POST') {
      const id = cardLinkMatch[1] as string;
      const order = await store.order(developer.id, id);
      const vault = options.vault;
      if (!vault || !vault.enabled || !vault.reveal) {
        throw new CommerceError('rail_unavailable', 'the card vault is off, so there is no card to show');
      }
      const paidWith = (order.receipt ?? '').startsWith('card:') ? (order.receipt as string).slice('card:'.length) : '';
      const cardId = paidWith || (vault.latest ? await vault.latest() : null);
      if (!cardId) {
        throw new CommerceError('not_found', 'no issued card to show yet');
      }
      const link = await vault.reveal(cardId);
      send(response, 200, { order_id: id, card_id: cardId, reveal_url: link.url, expires_at: link.expiresAt });
      return;
    }

    const payCardMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/pay-card$/.exec(path);
    if (payCardMatch && method === 'GET') {
      // A card payment drives a store's own checkout, which takes longer than a
      // caller will wait: the run is started once and read here until it settles.
      const id = payCardMatch[1] as string;
      const order = await store.order(developer.id, id);
      const live = cardPayments.get(id);
      const running = live ?? (order.cardPayment === null || order.cardPayment === undefined
        ? undefined
        : restoreRunLinks(order, order.cardPayment, originOf(request), at));
      if (!running && cardStarts.has(id)) {
        send(response, 200, {
          order_id: id,
          status: 'paying',
          started_at: at,
          next_step: 'The card payment is starting. Call pay_card with this order id again in a few seconds to read the outcome; nothing is paid twice.',
        });
        return;
      }
      if (!running) throw new CommerceError('not_found', 'no card payment has been started for this order');
      // A run recorded as paying by a process that is gone was interrupted after
      // the card may have been submitted: its outcome is unknown until reconciled.
      if (!live && running.status === 'paying') {
        send(response, 200, {
          order_id: id,
          ...running,
          status: 'pending',
          outcome_unknown: true,
          next_step: 'The card payment was interrupted before its outcome was recorded. Call pay_card with this order id to reconcile it from the vault; do not start a fresh order or charge the card again until it says paid or failed.',
        });
        return;
      }
      // A card charge of a total the person has not approved yet waits on their
      // fresh passkey approval: the link is minted fresh for this read.
      const awaitingApproval = running.approval_required === true ? await pendingOrderApproval(order, originOf(request)) : null;
      send(response, 200, {
        order_id: id,
        ...running,
        ...(awaitingApproval === null ? {} : { approval_url: awaitingApproval.url, approval_expires_at: awaitingApproval.expires_at }),
      });
      return;
    }
    if (payCardMatch && method === 'POST') {
      const id = payCardMatch[1] as string;
      const body = await readBody(request);
      // One setup at a time per order: the claim is taken before the first await
      // and held until the run is registered, so two concurrent calls never both
      // reach the card step. A call that finds the claim already taken still
      // proves the order is its own before it may read that run's state.
      if (cardStarts.has(id)) {
        const starting = await store.order(developer.id, id);
        assertOrderOwner(starting, body.user_ref, true);
        const running = cardStateFor(starting);
        send(response, 200, {
          order_id: id,
          ...(running ?? { status: 'paying', started_at: at }),
          next_step: 'A card payment for this order is already starting. Call pay_card with this order id again in a few seconds to read the outcome; nothing is paid twice.',
        });
        return;
      }
      cardStarts.add(id);
      try {
      const order = await store.order(developer.id, id);
      assertOrderOwner(order, body.user_ref, true);
      const vault = options.vault;
      // A Crossmint card allowance is approved on the vault's own page, and the
      // card still has to be minted and filled into the checkout afterwards: a
      // pending run is answered with its link while the person has not approved,
      // and resumed once they have. A charge already in flight is never filled
      // twice.
      const crossmintVault = vault?.id === 'crossmint' ? (vault as CrossmintVault) : null;
      // A vault that can carry an order passkey approval with its encrypted card
      // says so; one without that rail still waits on the network's own passkey.
      // The encrypted-card fallback is only ready while a signed consent for this
      // exact order and total is fresh; an old approval, another total, or a token
      // that is not ours waits on the vault's own verification like a plain card order.
      const consent = cardConsentFor(order, at);
      const railReady = (intent: CrossmintOrderIntent): boolean =>
        typeof crossmintVault?.railReadyForApprovedOrder === 'function'
          ? crossmintVault.railReadyForApprovedOrder(intent, consent, {
              orderId: order.id,
              termsHash: order.termsHash,
              userRefHash: order.userRefHash,
            })
          : cardRailReady(intent);
      // The run state is the live one when this process holds it, else what the
      // order recorded, so a restarted process still knows a run was in flight.
      const liveRun = cardPayments.get(id);
      const storedRun = order.cardPayment === null || order.cardPayment === undefined
        ? null
        : restoreRunLinks(order, order.cardPayment, originOf(request), at);
      let running: Record<string, unknown> | undefined = liveRun;
      if (liveRun === undefined && storedRun !== null) {
        running = storedRun.status === 'paying'
          ? { ...storedRun, status: 'pending', outcome_unknown: true }
          : storedRun;
      }
      // An order that already has a card allowance is reconciled against it before
      // anything new is started: a charge on it is recorded paid, an unused live
      // allowance needs the explicit retry, and no second allowance is minted.
      if (running === undefined && order.cardIntent !== null && order.cardIntent !== undefined && crossmintVault !== null) {
        const intentId = await adoptStoredCardIntent(order, at);
        if (intentId !== null) {
          running = { status: 'pending', card_transaction: intentId, started_at: order.cardIntent.at };
        }
      }
      // A failed card run is terminal: asking again answers the same failure
      // instead of starting another charge on an order that already failed.
      const settled = running;
      if (settled?.status === 'failed') {
        send(response, 200, {
          order_id: id,
          ...settled,
          next_step: typeof settled.next_step === 'string'
            ? settled.next_step
            : 'The card payment failed. Say so plainly, name the reason, and do not claim the booking is placed; nothing was charged and a fresh order is needed to try again.',
        });
        return;
      }
      // An order already paid is never charged again: asking again answers paid.
      if (order.status === 'paid' || order.status === 'placed' || order.status === 'shipped') {
        send(response, 200, {
          ...(settled?.status === 'paid' ? settled : {}),
          order_id: id,
          status: 'paid',
          ...(order.receipt === null ? {} : { receipt: order.receipt }),
          next_step: 'This order is already paid. Read the order to see where it stands; nothing is charged twice.',
        });
        return;
      }
      /** Record a full charge the vault confirms on the order and answer it paid. */
      const answerCardPaid = async (transactionId: string, state: Record<string, unknown>, excess: number | null = null): Promise<void> => {
        const current = await store.order(developer.id, id).catch(() => null) ?? order;
        // A charge above the approved total is still this order paid, but the
        // excess is the person's to know: it travels on every paid answer and is
        // kept on the order's card payment, never hidden behind the total.
        const over = excess !== null && excess > 0 ? { currency: order.total.currency, units: excess } : null;
        const overField = over === null ? {} : { overcharged: over };
        const overStep = over === null
          ? ''
          : ` The card was charged ${formatMoney(over)} ${over.currency} more than this order’s total of ${formatMoney(order.total)} ${order.total.currency}; say plainly that they were charged more than quoted, and that the excess will be looked into.`;
        if (current.status === 'awaiting_user') {
          await recordVaultApproval(store, developer.id, current, transactionId, at).catch(() => undefined);
          const paid = await store.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, {
            now: at,
            receipt: `card:${transactionId}`,
          }).catch(() => null);
          if (paid === null) {
            // The charge is real but the order did not record it: never cache
            // or report it paid from the card run alone.
            send(response, 200, {
              order_id: id,
              ...state,
              next_step: 'The card shows the full amount charged, but the order could not record the payment. Read the order with GET /v1/orders/:id before saying anything was paid.',
            });
            return;
          }
          notify(paid);
          const done: Record<string, unknown> = { ...state, ...overField, status: 'paid', outcome_unknown: false, card_transaction: transactionId, settled_at: Date.now() };
          delete done.can_retry;
          await rememberCardPayment(developer.id, id, done);
          send(response, 200, {
            order_id: id,
            ...done,
            next_step: `The vault card paid the store. Read the order to see it placed, and do not tell the person the money moved until the order says paid.${overStep}`,
          });
          return;
        }
        if (orderPaidOnRecord(current)) {
          const done: Record<string, unknown> = { ...state, ...overField, status: 'paid', outcome_unknown: false, card_transaction: transactionId, settled_at: Date.now() };
          delete done.can_retry;
          await rememberCardPayment(developer.id, id, done);
          send(response, 200, {
            order_id: id,
            ...done,
            next_step: `The vault card paid the store. Read the order to see it placed, and do not tell the person the money moved until the order says paid.${overStep}`,
          });
          return;
        }
        // The order is failed or cancelled and cannot take the payment: say what
        // the order is instead of reporting it paid from the card run's cache.
        send(response, 200, {
          order_id: id,
          ...state,
          ...overField,
          status: 'failed',
          reason: `the order is ${current.status} and cannot take this payment`,
          next_step: `The card shows the full amount spent, but this order is ${current.status} and was not marked paid. Do not tell the person it is paid; read the order before anything else.${overStep}`,
        });
      };
      /** Record a card run that definitely did not charge, and answer it failed. */
      const answerCardFailed = async (reason: string, state: Record<string, unknown>, nextStep: string): Promise<void> => {
        const current = await store.order(developer.id, id).catch(() => null);
        if (current !== null && current.status === 'awaiting_user') {
          const failed = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason }).catch(() => null);
          if (failed) notify(failed);
        }
        const done: Record<string, unknown> = {
          ...(typeof state.card_transaction === 'string' ? { card_transaction: state.card_transaction } : {}),
          ...(state.charged === undefined ? {} : { charged: state.charged }),
          status: 'failed',
          reason,
          next_step: nextStep,
          settled_at: Date.now(),
        };
        await rememberCardPayment(developer.id, id, done);
        send(response, 200, { order_id: id, ...done });
      };
      // A card run whose outcome was never read — the process died after the
      // store's pay button, or the vault could not be read after it was submitted
      // — is reconciled from the vault before anything else: a full charge is
      // recorded as paid, an in-flight charge is never doubled, and only an
      // allowance proven unused may be tried again.
      if (running !== undefined && running.outcome_unknown === true) {
        const cardTx = typeof running.card_transaction === 'string' && running.card_transaction !== ''
          ? running.card_transaction
          : (order.cardIntent?.intentId ?? '');
        let verdict:
          | { kind: 'paid'; transactionId: string; excess: number | null }
          | { kind: 'failed'; reason: string; nextStep: string; charged?: { currency: Currency; units: number } }
          | { kind: 'in_flight' | 'not_charged' | 'unknown'; nextStep: string; charged?: { currency: Currency; units: number } };
        if (cardTx === '') {
          // Nothing was submitted: the vault records its transaction before the
          // store's pay button is clicked, so a run with no transaction id never
          // reached the card step. The same order retries safely; a fresh order
          // would risk paying twice.
          verdict = {
            kind: 'not_charged',
            nextStep: 'The card payment was interrupted before anything was submitted, so nothing was charged. Call pay_card with this order id and {"retry": true} to try again on the same order; nothing is charged twice.',
          };
        } else if (crossmintVault !== null) {
          const intent = await crossmintVault.readIntent(order.userRefHash, cardTx).catch(() => null);
          const charge = intentCharge(intent);
          if (intent === null) {
            verdict = {
              kind: 'unknown',
              nextStep: 'The card was submitted but its outcome could not be read just now. Call pay_card with this order id again to reconcile it; do not start a fresh order or charge the card again until it says paid or failed.',
            };
          } else if (charge !== null && charge.spent > 0) {
            if (intentPaidInFull(intent, order.total)) {
              verdict = { kind: 'paid', transactionId: cardTx, excess: intentChargeExcess(intent, order.total) };
            } else {
              // Spent, but not this order's full total in its currency: the amount
              // is surfaced, and once the allowance can no longer charge the order
              // resolves as failed instead of waiting pending forever.
              const charged = { currency: order.total.currency, units: Math.round(charge.spent * 100) };
              const shown = `${formatMoney(charged)} ${charged.currency}`;
              verdict = intentLive(intent, at)
                ? {
                    kind: 'in_flight',
                    charged,
                    nextStep: `The card allowance shows a charge of ${shown} that is not this order’s full total of ${formatMoney(order.total)} ${order.total.currency}, so the order is not marked paid. Read the order before saying anything was paid; do not start a second charge.`,
                  }
                : {
                    kind: 'failed',
                    charged,
                    reason: `the card was charged ${shown}, not this order’s total of ${formatMoney(order.total)} ${order.total.currency}; nothing more will be charged`,
                    nextStep: `The card was charged ${shown}, which is not this order’s full total, and the allowance can no longer charge. The order is failed; say plainly what was charged and do not start another charge.`,
                  };
            }
          } else if (intent.status === 'expired' || intent.status === 'cancelled') {
            verdict = {
              kind: 'failed',
              reason: 'the card allowance expired before it was charged; nothing was charged',
              nextStep: 'The card was not charged: the allowance expired. Say so plainly; a fresh order is needed to try again.',
            };
          } else if ((charge !== null && charge.reserved > 0) || (charge === null && intentLive(intent, at))) {
            verdict = {
              kind: 'in_flight',
              nextStep: 'The card payment is still pending at the store. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid, and do not start a second charge.',
            };
          } else if (intent.status === 'active') {
            verdict = {
              kind: 'not_charged',
              nextStep: 'The card was not charged: the allowance is still unused. Call pay_card with this order id and {"retry": true} to try the payment again on the same approved allowance; nothing is charged twice.',
            };
          } else {
            verdict = {
              kind: 'unknown',
              nextStep: 'The card allowance is in an unexpected state. Read the order with GET /v1/orders/:id before doing anything else; do not start a second charge.',
            };
          }
        } else {
          const outcome = await vault?.status(cardTx).catch(() => 'unknown' as const) ?? 'unknown';
          if (outcome === 'paid') verdict = { kind: 'paid', transactionId: cardTx, excess: null };
          else if (outcome === 'failed') {
            verdict = {
              kind: 'failed',
              reason: 'the card payment did not go through; nothing was charged',
              nextStep: 'The card payment failed and nothing was charged. Say so plainly; a fresh order is needed to try again.',
            };
          } else {
            verdict = {
              kind: 'unknown',
              nextStep: 'The card was submitted but its outcome could not be confirmed. Call pay_card with this order id again to reconcile it; do not start a fresh order or charge the card again until it says paid or failed.',
            };
          }
        }
        if (verdict.kind === 'paid') {
          await answerCardPaid(verdict.transactionId, running, verdict.excess);
          return;
        }
        if (verdict.kind === 'failed') {
          await answerCardFailed(verdict.reason, { ...running, ...(verdict.charged === undefined ? {} : { charged: verdict.charged }) }, verdict.nextStep);
          return;
        }
        // A retry is honoured only after a short grace window: an authorisation
        // posted moments ago may not show on the allowance yet, and retrying
        // inside that window is how one charge gets submitted twice.
        const runStartedAt = typeof running.started_at === 'number' ? running.started_at : at;
        const retryGraceMs = options.cardRetryGraceMs ?? 15_000;
        const settling = verdict.kind === 'not_charged' && body.retry === true && at - runStartedAt < retryGraceMs;
        if (verdict.kind === 'not_charged' && body.retry === true && !settling) {
          // Proven unused after the grace window: the caller may start the run again on the same allowance.
          running = undefined;
        } else {
          const state: Record<string, unknown> = {
            ...running,
            status: 'pending',
            outcome_unknown: verdict.kind !== 'not_charged',
            ...(verdict.kind === 'not_charged' ? { can_retry: true } : {}),
            ...(verdict.charged === undefined ? {} : { charged: verdict.charged }),
            next_step: settling
              ? 'The card payment was submitted moments ago and the allowance still shows no charge; give it a few seconds, then call pay_card with this order id and {"retry": true}. Nothing is charged twice.'
              : verdict.nextStep,
          };
          await rememberCardPayment(developer.id, id, state);
          send(response, 200, { order_id: id, ...state });
          return;
        }
      }
      assertOpen(order, 'be paid');
      if (order.merchant === 'konga' || order.merchant === 'jumia') {
        const label = order.merchant === 'konga' ? 'Konga' : 'Jumia';
        throw new CommerceError('merchant_unsupported', `${label} is paid by the person on its own page: call POST /v1/orders/:id/place to fill the cart, then send them the cart link to log in and pay there.`, {
          order_id: id,
        });
      }
      // The person's own passkey over this order comes before any card is charged
      // or a cinema's own payment page is opened (Genesis is handoff-only, vault
      // or not). A cinema bank transfer is not a card order: its own refusal below
      // points at the transfer.
      const earlyTerms = await store.quoteForOrder(developer.id, order.quoteId).catch(() => null);
      const earlyAdapter = adapterFor(order.merchant);
      const earlyHandoff = earlyAdapter?.selfPays === true && earlyTerms !== null && earlyAdapter.handsOff?.(earlyTerms) === true;
      if (vault?.enabled === true && !earlyHandoff && !approvalCovers(order)) {
        const accountOrder = earlyAdapter?.selfPays === true && earlyTerms?.paymentMethod === 'account';
        if (!accountOrder) requireOrderApproval(order, originOf(request), 'pay-card');
      }
      // Asking again answers the run already in flight rather than paying twice.
      if (running && running.status === 'paying') {
        send(response, 200, {
          order_id: id,
          ...running,
          next_step: 'The card is paying the store. Read this again in a few seconds; nothing is paid until it says paid.',
        });
        return;
      }
      // A charge of a new total that already went through, now that the person
      // approved that total, is recorded paid from the same run: nothing more is
      // charged, and without their approval it stays pending above.
      if (running?.status === 'pending' && running.approval_required === true && approvalCovers(order)) {
        const tx = typeof running.card_transaction === 'string' ? running.card_transaction : '';
        // The person's approval of the new total is not proof the money moved:
        // the charge itself is read back from the vault before the order is
        // marked paid. Nothing is recorded paid on the stored state alone.
        let charge: 'paid' | 'pending' | 'failed' | 'unknown' = 'unknown';
        if (tx !== '') {
          if (crossmintVault !== null) {
            const intent = await crossmintVault.readIntent(order.userRefHash, tx).catch(() => null);
            const held = intentCharge(intent);
            if (intent !== null && held !== null && held.spent > 0 && intentPaidInFull(intent, order.total)) {
              charge = 'paid';
            } else if (intent !== null && (intent.status === 'expired' || intent.status === 'cancelled') && (held === null || held.spent <= 0)) {
              charge = 'failed';
            } else {
              charge = 'pending';
            }
          } else {
            charge = await vault?.status(tx).catch(() => 'unknown' as const) ?? 'unknown';
          }
        }
        if (charge === 'failed') {
          await answerCardFailed(
            'the card payment did not go through; nothing was charged',
            running,
            'The card payment failed and nothing was charged. Say so plainly; a fresh order is needed to try again.',
          );
          return;
        }
        if (charge !== 'paid') {
          send(response, 200, {
            order_id: id,
            ...running,
            status: 'pending',
            next_step: 'The person approved the new total; the card charge is still being confirmed with the vault. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid, and nothing more is charged.',
          });
          return;
        }
        await recordVaultApproval(store, developer.id, order, tx, at);
        const paid = await store.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, {
          now: at,
          receipt: `card:${tx}`,
        }).catch(() => null);
        if (paid === null) {
          send(response, 200, {
            order_id: id,
            ...running,
            next_step: 'The card shows the full amount charged and the person approved the new total, but the order could not record the payment. Read the order with GET /v1/orders/:id before saying anything was paid.',
          });
          return;
        }
        notify(paid);
        const done: Record<string, unknown> = {
          ...running,
          status: 'paid',
          outcome_unknown: false,
          card_transaction: tx,
          settled_at: Date.now(),
        };
        delete done.approval_required;
        delete done.approval_expires_at;
        delete done.can_retry;
        await rememberCardPayment(developer.id, id, done);
        send(response, 200, {
          order_id: id,
          ...done,
          next_step: 'The vault card paid the store at the total the person approved. Read the order to see it placed, and do not tell the person the money moved until the order says paid.',
        });
        return;
      }
      let crossmintResume = false;
      if (crossmintVault !== null && running?.status === 'pending') {
        if (typeof running.add_card_url === 'string') {
          const saved = await store.crossmintCard(order.userRefHash).catch(() => null);
          if (saved === null) {
            send(response, 200, {
              order_id: id,
              ...running,
              next_step: typeof running.next_step === 'string'
                ? running.next_step
                : 'Send this add-card link to the person as a message of its own. Nothing is ordered until they add a card; then call pay_card with this order id again to pay the store.',
            });
            return;
          }
          crossmintResume = true;
        } else {
          const intentId = typeof running.card_transaction === 'string' ? running.card_transaction : '';
          const intent = intentId === '' ? null : await crossmintVault.readIntent(order.userRefHash, intentId).catch(() => null);
          // The amounts are read defensively: a number, a decimal string or an
          // object carrying `value`. An unreadable amount is not "nothing charged".
          const charge = intentCharge(intent);
          if (typeof running.approval_url === 'string' && (intent === null || !railReady(intent))) {
            send(response, 200, {
              order_id: id,
              ...running,
              next_step: typeof running.next_step === 'string'
                ? running.next_step
                : 'Send this link to the person as a message of its own: they approve the card allowance with their passkey on the card page, then call pay_card with this order id again to pay the store. Nothing is paid before that.',
            });
            return;
          }
          // The card charged this order's full total in its own currency: record it
          // on the order instead of reading the same spent amount as pending
          // forever. A positive spent amount in another currency, or less than
          // the total, is not this order paid and stays pending.
          if (charge !== null && charge.spent > 0 && intentPaidInFull(intent, order.total)) {
            await answerCardPaid(intentId, running, intentChargeExcess(intent, order.total));
            return;
          }
          if (charge !== null && charge.spent > 0) {
            // Spent, but not this order's full total in its currency: not paid, and
            // not a reason to start a second charge over it either. The amount is
            // surfaced, and once the allowance can no longer charge the order is
            // failed instead of waiting pending forever.
            const charged = { currency: order.total.currency, units: Math.round(charge.spent * 100) };
            const shown = `${formatMoney(charged)} ${charged.currency}`;
            if (!intentLive(intent, at)) {
              await answerCardFailed(
                `the card was charged ${shown}, not this order’s total of ${formatMoney(order.total)} ${order.total.currency}; nothing more will be charged`,
                { ...running, charged },
                `The card was charged ${shown}, which is not this order’s full total, and the allowance can no longer charge. The order is failed; say plainly what was charged and do not start another charge.`,
              );
              return;
            }
            send(response, 200, {
              order_id: id,
              ...running,
              charged,
              next_step: `The card intent shows a charge of ${shown} that is not this order’s full total of ${formatMoney(order.total)} ${order.total.currency}, so the order is not marked paid. Read the order before saying anything was paid; do not start a second charge.`,
            });
            return;
          }
          const chargeInFlight = charge !== null && charge.reserved > 0;
          // A live intent whose amounts could not be read may already be charging:
          // answer pending rather than start a second run. Every intent that has
          // not expired or been cancelled is live, whatever its status says.
          const unreadableLive = intent !== null && charge === null && intentLive(intent, at);
          if (chargeInFlight || unreadableLive) {
            send(response, 200, {
              order_id: id,
              ...running,
              next_step: 'The card payment is still pending at the store. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid.',
            });
            return;
          }
          // A run whose card was already filled into the store's page is never
          // resumed into a second fill: the allowance showing no charge yet may be
          // a charge that has not landed. Only a dead allowance may be retried,
          // and only on the explicit retry flag.
          const wasFilled = Array.isArray(running.filled)
            ? running.filled.length > 0
            : typeof running.filled === 'number' && running.filled > 0;
          if (wasFilled) {
            if (intentLive(intent, at)) {
              send(response, 200, {
                order_id: id,
                ...running,
                status: 'pending',
                next_step: 'The card was filled into the store’s page and the allowance shows no charge yet. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid, and do not start a second charge.',
              });
              return;
            }
            if (body.retry !== true) {
              const state: Record<string, unknown> = {
                ...running,
                status: 'pending',
                outcome_unknown: false,
                can_retry: true,
                next_step: 'The card was not charged: the allowance expired before it was used. Call pay_card with this order id and {"retry": true} to try again; nothing is charged twice.',
              };
              await rememberCardPayment(developer.id, id, state);
              send(response, 200, { order_id: id, ...state });
              return;
            }
          }
          // A dead allowance is only replaced on the explicit retry flag: a
          // restarted process must not quietly mint a second allowance over one
          // that expired unused.
          if (intent !== null && !intentLive(intent, at) && body.retry !== true) {
            const state: Record<string, unknown> = {
              ...running,
              status: 'pending',
              outcome_unknown: false,
              can_retry: true,
              next_step: 'The card was not charged: the allowance expired before it was used. Call pay_card with this order id and {"retry": true} to try again; nothing is charged twice.',
            };
            await rememberCardPayment(developer.id, id, state);
            send(response, 200, { order_id: id, ...state });
            return;
          }
          if (intent === null) {
            // The intent could not be read just now and there is no approval link
            // to send: answer pending instead of starting a second run over a
            // charge that may already be in flight.
            send(response, 200, {
              order_id: id,
              ...running,
              next_step: 'The card payment is still pending at the store and could not be read just now. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid.',
            });
            return;
          }
          // The process may have restarted since this allowance was minted: adopt
          // it so the resumed run reuses the same intent instead of a second one.
          if (typeof crossmintVault.adoptIntent === 'function') {
            crossmintVault.adoptIntent({
              userRefHash: order.userRefHash,
              orderIntentId: intentId,
              expected: order.total,
              orderId: order.id,
              termsHash: order.termsHash,
              ...(consent === undefined ? {} : { cardConsent: consent }),
              idempotencyKey: order.id,
            });
          }
          crossmintResume = true;
        }
      }
      // A vault run that already injected the card and came back pending (the
      // store has not confirmed yet) is read from the vault, never started again:
      // a second run could charge the same order twice.
      if (
        crossmintVault === null
        && running?.status === 'pending'
        && typeof running.card_transaction === 'string'
        && running.card_transaction !== ''
        && typeof running.approval_url !== 'string'
        && typeof running.payment_url !== 'string'
      ) {
        const outcome = await vault?.status(running.card_transaction).catch(() => 'unknown' as const) ?? 'unknown';
        if (outcome === 'paid') {
          await answerCardPaid(running.card_transaction, running, null);
          return;
        }
        if (outcome === 'failed') {
          await answerCardFailed('the card payment did not go through; nothing was charged', running, 'The card payment failed and nothing was charged. Say so plainly; a fresh order is needed to try again.');
          return;
        }
        send(response, 200, {
          order_id: id,
          ...running,
          status: 'pending',
          next_step: 'The card payment is still pending at the store. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid, and do not start a second charge.',
        });
        return;
      }
      if (running && (running.status === 'paid' || typeof running.payment_url === 'string' || (typeof running.approval_url === 'string' && !crossmintResume))) {
        send(response, 200, {
          order_id: id,
          ...running,
          ...(typeof running.approval_url === 'string'
            ? { next_step: typeof running.next_step === 'string' ? running.next_step : 'Send this payment page to the person as a message of its own. They finish the card payment there; nothing is paid until they do.' }
            : typeof running.payment_url === 'string'
              ? { next_step: typeof running.next_step === 'string' ? running.next_step : 'Send payment_url to the person as a message of its own: they pay on Genesis’s own payment page by card. Nothing is paid until they do.' }
              : {}),
        });
        return;
      }
      // A card order is approved where the card is: the vault asks the person for
      // their passkey over this exact total, and that approval is the consent.
      // The order's own terms outlive the quote's ninety seconds: the person may
      // take longer than that to approve the link, and the card step still needs
      // the item and the cinema booking the order was made from.
      const terms = await store.quoteForOrder(developer.id, order.quoteId);
      const adapter = options.registry.get(order.merchant);
      // A cinema takes the card on its own payment page. The vault's own passkey
      // approval is the consent when it has one; a cinema that hands its own
      // payment page to the person opens no approval page of ours.
      const selfPays = adapter.selfPays === true || order.selfPays === true;
      if (selfPays && terms?.paymentMethod === 'account') {
        throw new CommerceError('merchant_unsupported', 'this cinema order is set to bank transfer: call place-transfer for the bank account details', {
          order_id: id,
        });
      }
      const vaultOwnApproval = vault?.enabled === true && vault.id === 'sapiom';
      const cardOrder = terms?.paymentMethod === 'vaulted_card' || (selfPays && vaultOwnApproval);
      if (!cardOrder && !selfPays) {
        // A missing quote cannot vouch for the payment method: fail closed rather
        // than charge a handoff order with the vault card.
        throw new CommerceError(
          'merchant_unsupported',
          terms === null
            ? 'this order has no card payment on record and its quote is gone: prepare a fresh quote'
            : 'this order is set to be paid on the store\'s own page, not with the vault card: call place to fill the cart and hand the link to the person',
          { order_id: id },
        );
      }
      const handsOff = selfPays && terms !== null && adapter.handsOff?.(terms) === true;
      const item = terms === null ? undefined : { id: terms.itemId, quantity: order.quantity };
      const handPayment = (adapter as {
        handPayment?(
          placed: typeof order,
          context: { userId: string; city: string; device: typeof order.device },
          item?: { id: string; quantity: number },
        ): Promise<{ url: string }>;
      }).handPayment;
      // The issued-card vault pays the processor's fields. When it is off, a store
      // that can open its own card step still has a page to hand the person: that
      // page is the payment, and nothing is charged here.
      if ((!vault || !vault.enabled) && approvalCovers(order) && typeof handPayment === 'function') {
        const handOwner = randomUUID();
        // A lease that cannot be recorded fails closed: nothing is started on a
        // claim the store could not confirm.
        const handLeased = await store.claimOrderLease(id, PAY_LEASE, CARD_RUN_LEASE_MS, at, handOwner).catch(() => false);
        const leased = handLeased && await store.claimCardRun(developer.id, id, CARD_RUN_LEASE_MS, at, handOwner).catch(() => false);
        if (!leased) {
          if (handLeased) await store.releaseOrderLease(id, PAY_LEASE, handOwner).catch(() => undefined);
          send(response, 200, {
            order_id: id,
            ...(running ?? { status: 'paying', started_at: at }),
            next_step: 'Another instance is starting the card payment for this order right now. Call pay_card with this order id again in a few seconds; nothing is paid twice.',
          });
          return;
        }
        const handPaying: Record<string, unknown> = { status: 'paying', started_at: at, lease_until: at + CARD_RUN_LEASE_MS, lease_owner: handOwner };
        await rememberCardPayment(developer.id, id, handPaying);
        let handLeaseLost = false;
        const handRenew = setInterval(() => {
          const until = now() + CARD_RUN_LEASE_MS;
          handPaying.lease_until = until;
          const lose = () => {
            handLeaseLost = true;
            clearInterval(handRenew);
          };
          void store.renewCardRun(developer.id, id, CARD_RUN_LEASE_MS, now(), handOwner).then((held) => {
            if (!held) lose();
          }).catch(lose);
          void store.renewOrderLease(id, PAY_LEASE, CARD_RUN_LEASE_MS, now(), handOwner).then((held) => {
            if (!held) lose();
          }).catch(lose);
        }, CARD_RUN_LEASE_MS / 3);
        handRenew.unref?.();
        void (async () => {
          try {
            if (handLeaseLost) {
              throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-card again. Nothing was charged by this attempt.');
            }
            const handed = await handPayment(
              order,
              { userId: order.userRefHash, city: order.city, device: order.device },
              item,
            );
            await rememberCardPayment(developer.id, id, { status: 'pending', approval_url: handed.url, settled_at: Date.now() });
          } catch (error) {
            await rememberCardPayment(developer.id, id, {
              status: 'failed',
              reason: error instanceof Error ? error.message : 'the checkout could not be opened',
              settled_at: Date.now(),
            });
          } finally {
            clearInterval(handRenew);
            await store.releaseOrderLease(id, PAY_LEASE, handOwner).catch(() => undefined);
          }
        })();
        send(response, 200, {
          order_id: id,
          status: 'paying',
          next_step: 'The store checkout is opening. Call pay_card with this order id in a few seconds; it returns the payment page for the person to finish. Nothing is paid until they pay there.',
        });
        return;
      }
      // A cinema takes the card on its own payment page: with no vault it still
      // opens the booking and hands that page to the person, so the card option
      // never dead-ends on a vault that is off.
      const cinemaHandoff = selfPays && typeof adapter.payByCard === 'function';
      if ((!vault || !vault.enabled) && !cinemaHandoff) {
        throw new CommerceError('rail_unavailable', 'the card vault is off; hand the page to the person instead');
      }
      // A card charge never runs on an approval the server made up: a vault charge
      // carries the passkey approval the person gave on the order's own page, and
      // a vault that is off only hands the person the merchant's payment page.
      // Only an approval for this order's exact terms is consent to charge it.
      const approved = approvalCovers(order) ? order.approval : null;
      if (approved === null && vault?.enabled === true && !earlyHandoff) requireOrderApproval(order, originOf(request), 'pay-card');
      if (!adapter.payByCard) {
        if (adapter.rails.includes('card_vault')) {
          throw new CommerceError(
            'merchant_unsupported',
            `${order.merchant} takes the vault card through the store’s own checkout: call POST /v1/orders/:id/pay-vault (the pay_with_vault tool) for this order, not pay_card.`,
            { order_id: id, next_action: 'pay_with_vault' },
          );
        }
        throw new CommerceError('merchant_unsupported', `${order.merchant} cannot be paid by card`);
      }
      // The run must reuse the session the person linked, and a session is keyed by
      // the order's own user-ref hash — not by the developer, which would find nothing.
      // The cart an earlier browser run filled may be gone by now (a guest cart is a
      // cookie, and a fresh context starts without it), so hand the item back for a
      // re-add rather than failing on an empty cart.
      // The quote may have been pruned since the order was placed; a missing one only
      // costs us the item id, which the cart re-add uses, so the payment still runs.
      // The run is started and answered at once: a browser payment outlives any
      // caller's patience, and a caller that gave up must not be told it failed.
      // The run snapshot may be stale after the awaits above: a run that paid in
      // the meantime is answered as paid instead of started a second time.
      const latest = cardStateFor(order);
      if (latest !== undefined && latest.status === 'paid') {
        send(response, 200, {
          order_id: id,
          ...latest,
          next_step: 'The vault card paid the store. Read the order to see it placed, and do not tell the person the money moved until the order says paid.',
        });
        return;
      }
      const payByCard = adapter.payByCard.bind(adapter);
      const origin = originOf(request);
      const priorApprovalUrl = typeof running?.approval_url === 'string' ? running.approval_url : undefined;
      const priorAddCardUrl = typeof running?.add_card_url === 'string' ? running.add_card_url : undefined;
      // One card run at a time across processes too: the order's own row is the
      // lease, so a second instance reads the run instead of charging in parallel.
      // The lease is renewed while this process is alive, so a long run never
      // loses it, and a renewal that fails stops the run before it submits.
      const runOwner = randomUUID();
      // The same order lease a vault checkout takes, so pay_card and pay_vault
      // never run for one order at once; a lease the store cannot record fails
      // closed (nothing is charged).
      const payLeased = await store.claimOrderLease(id, PAY_LEASE, CARD_RUN_LEASE_MS, at, runOwner).catch(() => false);
      const leased = payLeased && await store.claimCardRun(developer.id, id, CARD_RUN_LEASE_MS, at, runOwner).catch(() => false);
      if (!leased) {
        if (payLeased) await store.releaseOrderLease(id, PAY_LEASE, runOwner).catch(() => undefined);
        send(response, 200, {
          order_id: id,
          ...(running ?? { status: 'paying', started_at: at }),
          next_step: 'Another instance is paying this order with the card right now. Call pay_card with this order id again in a few seconds; nothing is charged twice.',
        });
        return;
      }
      const paying: Record<string, unknown> = { status: 'paying', started_at: at, lease_until: at + CARD_RUN_LEASE_MS, lease_owner: runOwner };
      await rememberCardPayment(developer.id, id, paying);
      let leaseLost = false;
      const renewTimer = setInterval(() => {
        const until = now() + CARD_RUN_LEASE_MS;
        paying.lease_until = until;
        const lose = () => {
          leaseLost = true;
          clearInterval(renewTimer);
        };
        void store.renewCardRun(developer.id, id, CARD_RUN_LEASE_MS, now(), runOwner).then((held) => {
          if (!held) lose();
        }).catch(lose);
        void store.renewOrderLease(id, PAY_LEASE, CARD_RUN_LEASE_MS, now(), runOwner).then((held) => {
          if (!held) lose();
        }).catch(lose);
      }, CARD_RUN_LEASE_MS / 3);
      renewTimer.unref?.();
      void (async () => {
        try {
          const result = await payByCard(
            { ...order, approval: approved },
            { userId: order.userRefHash, city: order.city, device: order.device },
            vault ?? new DisabledVault(),
            item,
            terms ?? undefined,
            {
              ...(consent === undefined ? {} : { cardConsent: consent }),
              aborted: () => leaseLost,
              onTransaction: async (transactionId: string) => {
                // The lease must still be this process's own before anything is
                // submitted: a run that lost it to another instance stops here.
                if (leaseLost) {
                  throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-card again. Nothing was charged by this attempt.', {
                    lease_lost: true,
                  });
                }
                const held = await store.renewCardRun(developer.id, id, CARD_RUN_LEASE_MS, now(), runOwner).catch(() => false);
                const orderHeld = await store.renewOrderLease(id, PAY_LEASE, CARD_RUN_LEASE_MS, now(), runOwner).catch(() => false);
                if (!held || !orderHeld) {
                  leaseLost = true;
                  throw new CommerceError('conflict', 'another instance took over this card run; nothing was submitted', {
                    lease_lost: true,
                  });
                }
                const until = now() + CARD_RUN_LEASE_MS;
                paying.lease_until = until;
                const saved = await rememberCardPayment(developer.id, id, {
                  status: 'paying',
                  card_transaction: transactionId,
                  started_at: at,
                  lease_until: until,
                  lease_owner: runOwner,
                });
                if (crossmintVault !== null) {
                  await store.setCardIntent(developer.id, id, { intentId: transactionId, total: order.total, at }).catch(() => undefined);
                }
                // Never submit a card charge this process could not record: a
                // restart would see nothing and could submit a second one.
                if (!saved) throw new CommerceError('rail_unavailable', 'the card run could not be recorded on the order, so nothing was submitted');
              },
            },
          );
          // One allowance per order: keep the intent id on the order so a restart
          // or a retry resumes this allowance instead of minting a second one.
          if (crossmintVault !== null && typeof result.transactionId === 'string' && result.transactionId !== '' && !result.transactionId.startsWith('handoff_')) {
            await store.setCardIntent(developer.id, id, { intentId: result.transactionId, total: order.total, at }).catch(() => undefined);
          }
          // A cinema booking is created before its payment page is paid: the
          // booking number and the page to watch are kept on the order even when
          // the card has not settled yet.
          if (result.merchantOrderRef || result.statusUrl) {
            await store.setMerchantPlaced(id, {
              ref: result.merchantOrderRef ?? null,
              statusUrl: result.statusUrl ?? null,
            }, at);
          }
          // The merchant's own checkout states the final total (a booking fee, for
          // one). A total different from the approved one is a new consent: the
          // person's caps are re-checked, the new total and its terms are recorded
          // (so the old approval no longer covers the order), and a charge of the
          // new total waits for their fresh approval before the order is paid.
          let repriced: Money | null = null;
          if (result.amount && result.amount.currency === order.total.currency && result.amount.units !== order.total.units) {
            const shown = `${formatMoney(result.amount)} ${result.amount.currency}`;
            const approvedShown = `${formatMoney(order.total)} ${order.total.currency}`;
            const tooHigh = result.amount.units > order.maxSpend.units;
            const priced = tooHigh
              ? { ok: false as const, message: `the store charged ${shown}, above the ${formatMoney(order.maxSpend)} ${order.maxSpend.currency} the person approved` }
              : await repriceOrder(await capsFor(order.userRefHash), developer.id, order, result.amount, terms, at);
            if (!priced.ok) {
              await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason: priced.message }).catch(() => null);
              await rememberCardPayment(developer.id, id, {
                status: 'failed',
                card_transaction: result.transactionId,
                charged: result.amount,
                reason: priced.message,
                settled_at: Date.now(),
                next_step: `${priced.message[0]?.toUpperCase() ?? ''}${priced.message.slice(1)}. The card was charged ${shown}; the order is failed. Say plainly what was charged and do not start another charge.`,
              });
              return;
            }
            repriced = result.amount;
            if (result.kind === 'paid') {
              const fresh = await store.order(developer.id, id).catch(() => order);
              const approval = await pendingOrderApproval(fresh, origin);
              await rememberCardPayment(developer.id, id, {
                status: 'pending',
                outcome_unknown: false,
                card_transaction: result.transactionId,
                charged: repriced,
                approval_required: true,
                ...(approval === null ? {} : { approval_url: approval.url, approval_expires_at: approval.expires_at }),
                settled_at: Date.now(),
                next_step: `The store charged ${shown}, not the ${approvedShown} the person approved. Send them the order's approval link (GET /v1/orders/:id shows approval_url) as a message of its own so they approve the new total, then call pay_card with this order id again to record it paid; nothing more is charged.`,
              });
              return;
            }
          }
          if (result.kind === 'paid') {
            await recordVaultApproval(store, developer.id, order, result.transactionId, at);
            const next = await store.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, {
              now: at,
              receipt: `card:${result.transactionId}`,
            });
            notify(next);
            if (result.merchantOrderRef) {
              const placed = await store.recordEvent(developer.id, id, { type: 'merchant_confirmed', actor: 'merchant' }, { now: at });
              notify(placed);
            }
          }
          if (result.kind === 'failed') {
            const next = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason: 'the card payment did not go through; nothing was charged' });
            notify(next);
          }
          // A Crossmint order intent waiting for the person's passkey has no
          // approval link of its own: the vault's verify page is the link, minted
          // here for this person and this intent. An intent whose rail is already
          // active has been approved; a pending charge there is not a new approval.
          let crossmintApprovalUrl: string | undefined;
          let vaultApprovalLink = false;
          const fillBlocked = result.kind === 'pending' && typeof result.reason === 'string' && result.reason !== '';
          if (result.kind === 'pending' && !fillBlocked) {
            if (result.approvalUrl) {
              crossmintApprovalUrl = result.approvalUrl;
            } else if (crossmintVault !== null) {
              const intent = await crossmintVault.readIntent(order.userRefHash, result.transactionId).catch(() => null);
              if (intent !== null && !railReady(intent)) {
                // An approval link minted for an earlier intent names that intent,
                // not this one: only the same intent's link is reused.
                const sameIntent = typeof priorApprovalUrl === 'string'
                  && priorApprovalUrl.includes(`intent=${encodeURIComponent(result.transactionId)}`);
                crossmintApprovalUrl = sameIntent
                  ? priorApprovalUrl
                  : crossmintVerifyLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, orderIntentId: result.transactionId, now: at }).url;
                vaultApprovalLink = true;
              }
            }
          }
          // The person may take longer than the quote's ninety seconds to approve
          // the card allowance: keep the terms readable while the link is open.
          if (crossmintVault !== null && result.kind === 'pending' && typeof crossmintApprovalUrl === 'string' && terms !== null) {
            await holdQuoteForLink(developer.id, order, terms, at);
          }
          // A cinema that hands its own payment page over (Genesis) returns that
          // page as payment_url: the person pays there, nothing is charged here.
          const handoffPage = handsOff && result.kind === 'pending' && typeof result.approvalUrl === 'string' && result.approvalUrl !== ''
            ? result.approvalUrl
            : undefined;
          await rememberCardPayment(developer.id, id, {
            status: result.kind,
            card_transaction: result.transactionId,
            ...(result.kind === 'pending' && result.handedOff === true ? { handed_off: true } : {}),
            ...(result.kind === 'pending' && typeof result.reason === 'string' ? { reason: result.reason } : {}),
            ...(result.kind === 'pending' && typeof result.rail === 'string' ? { rail: result.rail } : {}),
            ...(handoffPage !== undefined ? { payment_url: handoffPage } : result.kind === 'pending' && crossmintApprovalUrl ? { approval_url: crossmintApprovalUrl } : {}),
            ...(result.kind !== 'failed' && 'injection' in result ? { filled: result.injection.filled } : {}),
            // A store that hands out a delivery PIN states it after payment; it
            // belongs to the person, so it travels with the answer.
            ...(result.kind === 'paid' && result.orderPin ? { order_pin: result.orderPin } : {}),
            ...(result.merchantOrderRef ? { merchant_order_ref: result.merchantOrderRef } : {}),
            ...(selfPays && result.kind === 'pending'
              ? {
                  next_step: handoffPage !== undefined
                    ? `${typeof result.reason === 'string' && result.reason !== '' ? `${result.reason} ` : ''}Send payment_url to the person as a message of its own: they pick seats and pay on Genesis’s own payment page by card. There is no passkey step. Nothing is paid until they do; do not say it is paid until the order says paid.`
                    : fillBlocked
                      ? `${result.reason}. Nothing was charged. Do not ask the person to approve the card allowance again. Offer a bank transfer instead: call place_transfer with this order id for the account the cinema page states.`
                    : vaultApprovalLink
                      ? 'Send this link to the person as a message of its own: they approve the card allowance with their passkey on the card page, then call pay_card with this order id again to pay the cinema. Nothing is paid before that.'
                      : typeof result.approvalUrl === 'string' && result.approvalUrl !== ''
                        ? 'Send this payment page link to the person as a message of its own. They confirm and pay there by card; nothing is paid until they do. Do not say it is paid until the order says paid.'
                        : 'The cinema payment page has not confirmed the card yet. Call observe_order with this order id to read the payment page; never send the payment page link to the person.',
                }
              : {}),
            ...(!selfPays && result.kind === 'pending' && vaultApprovalLink
              ? {
                  next_step: 'Send this link to the person as a message of its own: they approve the card allowance with their passkey on the card page, then call pay_card with this order id again to pay the store. Nothing is paid before that.',
                }
              : {}),
            ...(!selfPays && result.kind === 'pending' && !vaultApprovalLink && crossmintApprovalUrl === undefined
              ? {
                  next_step: 'The card payment is still pending at the store. Call pay_card with this order id again in a few seconds to read the outcome; do not say it is paid until it says paid.',
                }
              : {}),
            settled_at: Date.now(),
          });
        } catch (error) {
          // A Crossmint card allowance that cannot be minted yet is a wait on the
          // person, not a failed payment: no card saved yet.
          if (crossmintVault !== null && error instanceof CommerceError && error.code === 'approval_required'
            && error.details.next_action === 'save_card') {
            // A cinema booking made before the card step is kept on the order, so
            // the retry after the card is saved resumes that booking.
            const heldRef = typeof error.details.merchant_order_ref === 'string' ? error.details.merchant_order_ref : null;
            const heldUrl = typeof error.details.status_url === 'string' ? error.details.status_url : null;
            if (heldRef !== null || heldUrl !== null) await store.setMerchantPlaced(id, { ref: heldRef, statusUrl: heldUrl }, at).catch(() => undefined);
            const addCardUrl = priorAddCardUrl ?? crossmintCardLink({ secret: options.approvalSecret, origin, userRefHash: order.userRefHash, now: at }).url;
            if (terms !== null) await holdQuoteForLink(developer.id, order, terms, at);
            await rememberCardPayment(developer.id, id, {
              status: 'pending',
              add_card_url: addCardUrl,
              next_step: 'Send this add-card link to the person as a message of its own. Nothing is ordered until they add a card; then call pay_card with this order id again to pay the store.',
              settled_at: Date.now(),
            });
            return;
          }
          const reason = error instanceof Error ? error.message : 'the card payment could not be driven';
          if (error instanceof CommerceError && error.details.lease_lost === true && error.code === 'conflict') {
            await rememberCardPayment(developer.id, id, {
              status: 'pending',
              reason,
              next_step: 'This payment lost its lease before the store was charged. Call pay_card with this order id again. Nothing was charged by this attempt.',
              settled_at: Date.now(),
            });
            return;
          }
          // A card that was already submitted and whose outcome could not be read
          // is never "nothing was charged": the order stays open and the run is
          // recorded so the next pay_card reconciles it from the vault instead of
          // charging again or telling the person nothing happened.
          if (error instanceof CommerceError && error.code === 'outcome_unknown') {
            const transactionId = typeof error.details.transaction_id === 'string' ? error.details.transaction_id : undefined;
            await rememberCardPayment(developer.id, id, {
              status: 'pending',
              outcome_unknown: true,
              ...(transactionId !== undefined ? { card_transaction: transactionId } : {}),
              reason,
              next_step: 'The card was submitted to the store but its outcome could not be read, so it may have been charged. Call pay_card with this order id again to reconcile it from the vault; do not start a fresh order or charge the card again until it says paid or failed.',
              settled_at: Date.now(),
            });
            return;
          }
          // A card run that threw before the store's pay button is a failed payment:
          // nothing was charged. Record it so the order status says failed and no
          // retry charges twice. An order that already moved past awaiting_user is
          // not touched.
          const latestOrder = await store.order(developer.id, id).catch(() => null);
          if (latestOrder !== null && latestOrder.status === 'awaiting_user') {
            const failed = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason }).catch(() => null);
            if (failed) notify(failed);
          }
          await rememberCardPayment(developer.id, id, {
            status: 'failed',
            reason,
            next_step: 'The card payment failed. Say so plainly, name the reason, and do not claim the booking is placed; nothing was charged and a fresh order is needed to try again.',
            settled_at: Date.now(),
          });
        } finally {
          clearInterval(renewTimer);
          await store.releaseOrderLease(id, PAY_LEASE, runOwner).catch(() => undefined);
        }
      })();
      send(response, 200, {
        order_id: id,
        status: 'paying',
        next_step: 'The card is paying the store. Read this again in a few seconds; nothing is paid until it says paid.',
      });
      return;
      } finally {
        cardStarts.delete(id);
      }
    }

    // Paying a store checkout with the card its person stored in the vault. The
    // answer is the vault's approval link; the browser stays on the store's checkout
    // holding the processor request paused until the person approves on their own
    // device, and the page carries on with the processor's answer when they do.
    // GET reads where that payment stands.
    const payVaultMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/pay-vault$/.exec(path);
    if (payVaultMatch && (method === 'POST' || method === 'GET')) {
      const id = payVaultMatch[1] as string;
      const order = await store.order(developer.id, id);
      const recorded = order.receipt?.startsWith('vault:') ? order.receipt.slice('vault:'.length) : null;
      const paidNextStep = 'The vault card paid the store; the store’s own page is the witness to the order. Watch it with POST /v1/orders/:id/observe.';
      const placedNextStep = 'The vault card paid the store and the order is placed. Give the person the order number and tell them the store will send tracking; do not promise a delivery date the store did not give.';
      const approvalNextStep = 'Send this link to the person: they approve the store and the amount with their passkey in the vault, and the card pays the checkout then. Nothing more is sent by the caller.';
      const merchantApprovalNextStep = 'Send this link to the person: they approve the store and the amount with their passkey in the vault, and the order is placed then.';
      const otherPurchase = ' If they also asked for another item, buy that one now and send its own approval link. Do not say a second link appears after they pay this one.';
      const relay = (step: string, reply: string | null | undefined): string => {
        const said = (reply ?? '').trim();
        const words = said === '' ? step : `${step} The store said: “${said.slice(0, 500)}”. Say that.`;
        return cardThroughStore ? `${words}${otherPurchase}` : words;
      };
      const addCardNextStep = 'Send this link to the person: they add a card in the vault, then call POST /v1/orders/:id/pay-vault again to place the order. Nothing is ordered before that.';
      const codeNextStep = 'Send this link to the person as a message of its own: their bank sent a one-time code for this payment, and they enter it there — the code goes straight to the card vault, never through Bailey. The store finishes the payment once they do. When they say they entered it, call POST /v1/orders/:id/pay-vault with this order id again to finish the order; nothing is charged twice.';
      const codeSubmittedNextStep = 'The person entered the one-time code. Call POST /v1/orders/:id/pay-vault with this order id again to read the outcome; nothing is charged twice.';
      const verificationNextStep = 'Send this link to the person as a message of its own: they verify their identity with the provider there, and nothing is ordered until it passes. Once they say it is done, call POST /v1/orders/:id/pay-vault again to place the order.';
      const kycPendingNextStep = 'The person’s identity verification is under review with the provider. Ask them to wait; once it is approved, call POST /v1/orders/:id/pay-vault again to place the order.';
      const kycUnknownNextStep = 'The store says the person must finish identity verification before this order can be paid, but the verification link could not be read just now. Call POST /v1/orders/:id/pay-vault again to retry; nothing was ordered.';
      // A store that takes the vault card through its own API (opencommerce) has no
      // page to drive: confirming the order is the payment, and the answer is the
      // placed order or the vault's own approval link.
      const cardThroughStore = options.registry.has(order.merchant)
        && options.registry.get(order.merchant).rails.includes('card_vault');
      const approvalStep = cardThroughStore ? merchantApprovalNextStep : approvalNextStep;

      if (method === 'GET') {
        const running = vaultStateFor(order, originOf(request), at);
        if (running && running.status !== 'paid' && running.status !== 'failed') {
          send(response, 200, {
            order_id: id,
            ...running,
            next_step: running.status === 'awaiting_input'
              ? (running.next_step ?? 'The store’s checkout asked for details it does not have yet. Ask the person for them, quote the same link again with them in answers, then call POST /v1/orders/:id/pay-vault again with this order id; nothing was ordered.')
              : running.status === 'awaiting_approval'
              ? relay(approvalStep, running.reply)
              : running.status === 'needs_card'
                ? running.add_card_url
                  ? addCardNextStep
                  : 'No card is saved in the vault for this person: POST /v1/crossmint/cards with the payment method id from their save-card flow, then call POST /v1/orders/:id/pay-vault again. Nothing is ordered before that.'
                : running.status === 'awaiting_verification'
                  ? running.verification_kind === 'one_time_code'
                    ? running.verification_state === 'submitted'
                      ? codeSubmittedNextStep
                      : running.verification_url
                        ? codeNextStep
                        : 'The store’s bank asked for a one-time code. Read the order for the code link, send it to the person, and call POST /v1/orders/:id/pay-vault again once they have entered it; nothing is charged twice.'
                    : running.order_intent_id
                      ? running.verification_url
                        ? 'Send this link to the person as a message of its own: they approve the card allowance with their passkey on the card page, then call POST /v1/orders/:id/pay-vault again. Nothing is ordered before that.'
                        : 'The person must approve this card allowance with their passkey on the card page, then call POST /v1/orders/:id/pay-vault again. Nothing is ordered before that.'
                      : running.verification_url
                        ? verificationNextStep
                        : running.kyc_status === 'pending'
                          ? kycPendingNextStep
                          : kycUnknownNextStep
                  : 'The vault card is paying the store; read this again for the outcome.',
          });
          return;
        }
        if (recorded) {
          send(response, 200, {
            order_id: id,
            status: 'paid',
            authorization_id: recorded,
            ...(cardThroughStore ? { merchant_order_ref: recorded } : {}),
            ...(running ? { charged_amount: running.charged_amount, charged_kind: running.charged_kind, reply: running.reply } : {}),
            next_step: cardThroughStore ? relay(placedNextStep, running?.reply) : paidNextStep,
          });
          return;
        }
        if (running) {
          send(response, 200, { order_id: id, ...running, next_step: 'The vault did not pay this order. Pay it another way or read the order for where it stands.' });
          return;
        }
        throw new CommerceError('not_found', 'this order has no vault payment running or recorded');
      }

      const body = await readBody(request);
      if (method === 'POST') {
        assertOrderOwner(order, body.user_ref, true);
        assertOpen(order, 'be paid');
      }
      if (method === 'POST' && (order.merchant === 'konga' || order.merchant === 'jumia')) {
        const label = order.merchant === 'konga' ? 'Konga' : 'Jumia';
        throw new CommerceError('merchant_unsupported', `${label} is paid by the person on its own page: call POST /v1/orders/:id/place to fill the cart, then send them the cart link to log in and pay there.`, {
          order_id: id,
        });
      }
      // The person's own passkey over this order comes before any card is charged
      // and before the quote is read: an order waiting on its approval link must
      // answer that link, not fail on a quote that ran out while they read it.
      if (method === 'POST') requireOrderApproval(order, originOf(request), 'pay-vault');
      // A card order is approved where the card is: the vault asks the person for
      // their passkey over this exact amount, and that approval is the consent. The
      // ceiling still holds, because the order's total was priced against max_spend
      // when it was created and the vault is asked for that same total.
      //
      // A quote is short-lived; an order the vault already paid, or one waiting on
      // its approval link, can be read back long after it expired, so only a new
      // payment needs the terms.
      let terms: QuoteTerms | null;
      if (cardThroughStore) {
        terms = await store.quote(developer.id, order.quoteId).catch((error: unknown) => {
          if (error instanceof CommerceError && error.code === 'quote_expired') return null;
          throw error;
        });
      } else {
        terms = await store.quoteForOrder(developer.id, order.quoteId);
        if (terms === null) {
          if (order.status === 'awaiting_user') {
            const failed = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'system' }, { now: at, reason: 'the quote expired before the order was paid' }).catch(() => null);
            if (failed) notify(failed);
          }
          throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
        }
      }
      const known = vaultStateFor(order, originOf(request), at);
      if (recorded) {
        send(response, 200, {
          order_id: id,
          status: 'paid',
          authorization_id: recorded,
          already: true,
          ...(known?.reply ? { reply: known.reply } : {}),
          next_step: cardThroughStore ? relay(placedNextStep, known?.reply) : paidNextStep,
        });
        return;
      }
      // A store that takes the vault card through its own API answers the same
      // approval link while the person has not answered it yet. Asking it again is
      // how the outcome is read once they have: the placed order, or the sandbox's
      // nothing-charged answer. A browser checkout is read from its own run instead.
      const waitingOnPerson = known !== undefined && (known.status === 'awaiting_approval' || known.status === 'needs_card' || known.status === 'awaiting_verification' || known.status === 'awaiting_input');
      if (!cardThroughStore) {
        if (known && known.status === 'awaiting_approval') {
          send(response, 200, { order_id: id, ...known, already: true, next_step: approvalStep });
          return;
        }
        if (known && known.status === 'needs_card' && known.add_card_url) {
          send(response, 200, { order_id: id, ...known, already: true, next_step: addCardNextStep });
          return;
        }
      }
      if (terms === null) {
        // The quote ran out before anything was paid: this order can no longer be
        // paid, so what it held against the person's caps is released.
        if (order.status === 'awaiting_user') {
          const failed = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'system' }, { now: at, reason: 'the quote expired before the order was paid' }).catch(() => null);
          if (failed) notify(failed);
        }
        throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
      }
      if (cardThroughStore) {
        const adapter = options.registry.get(order.merchant);
        if (adapter.selfPays) {
          throw new CommerceError('merchant_unsupported', 'this cinema takes payment on its own page: call pay-card for the vault card or place-transfer for the bank account details', {
            order_id: id,
          });
        }
        if (order.merchantOrderRef) {
          send(response, 200, {
            order_id: id,
            status: 'paid',
            authorization_id: order.merchantOrderRef,
            merchant_order_ref: order.merchantOrderRef,
            already: true,
            ...(known?.reply ? { reply: known.reply } : {}),
            next_step: relay(placedNextStep, known?.reply),
          });
          return;
        }
        const retrying = waitingOnPerson && known !== undefined;
        const entry: VaultPaymentView = retrying
          ? known
          : {
              status: 'starting',
              authorization_id: null,
              approval_url: null,
              amount_display: null,
              expires_at: null,
              charged_amount: null,
              charged_kind: null,
              reason: null,
            };
        // One vault checkout at a time across processes: a second instance reads
        // the run instead of placing or charging the order in parallel. The lease
        // is renewed while this process is alive and released when the call
        // answers, so a retry after a crash waits out the lease at most.
        const vaultOwner = randomUUID();
        // A lease that cannot be recorded fails closed: no checkout is placed or
        // charged on a claim the store could not confirm.
        const vaultLeased = await store.claimOrderLease(id, PAY_LEASE, VAULT_RUN_LEASE_MS, at, vaultOwner).catch(() => false);
        if (!vaultLeased) {
          send(response, 200, {
            order_id: id,
            ...(known ?? { status: 'pending' }),
            next_step: 'Another instance is paying this order right now. Call pay-vault with this order id again in a few seconds; nothing is ordered or charged twice.',
          });
          return;
        }
        let vaultLeaseLost = false;
        const vaultRenew = setInterval(() => {
          void store.renewOrderLease(id, PAY_LEASE, VAULT_RUN_LEASE_MS, now(), vaultOwner).then((held) => {
            if (!held) {
              vaultLeaseLost = true;
              clearInterval(vaultRenew);
            }
          }).catch(() => {
            vaultLeaseLost = true;
            clearInterval(vaultRenew);
          });
        }, VAULT_RUN_LEASE_MS / 3);
        vaultRenew.unref?.();
        if (!retrying) await rememberVaultPayment(developer.id, id, entry);
        // The order's one card allowance is adopted before the store is asked to
        // place it: a retry or a restarted process resumes that allowance instead
        // of minting a second one.
        await adoptStoredCardIntent(order, at);
        // The shopper's own id in the vault is where an identity check is read for
        // them: without it a `kyc_required` refusal has no page to hand back.
        const vaultUser = await vaultUserFor(order.userRefHash, at).catch(() => null);
        const consent = cardConsentFor(order, at);
        try {
          if (vaultLeaseLost) {
            throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-vault again. Nothing was charged by this attempt.');
          }
          const placed = await viaQueue(order.merchant, () => adapter.startOrder(
            {
              terms,
              approvalUrl: `${originOf(request)}/approve?order=${id}`,
              maxSpend: order.maxSpend,
              userRefHash: order.userRefHash,
              orderId: order.id,
              termsHash: order.termsHash,
              approvedTotal: order.total,
              // The person's signed consent to this exact order's total: a store
              // whose card rail would otherwise ask for its own verification does
              // not ask the person again while the consent covers the total.
              ...(consent === undefined ? {} : { cardConsent: consent }),
              ...(vaultUser === null ? {} : { vaultUserId: vaultUser.userId }),
              abort: () => vaultLeaseLost,
            },
            orderContext(order),
          ));
          if (typeof placed.orderIntentId === 'string' && placed.orderIntentId !== '') {
            await store.setCardIntent(developer.id, id, { intentId: placed.orderIntentId, total: order.total, at }).catch(() => undefined);
          }
          await store.setMerchantPlaced(id, { ref: placed.merchantOrderId, statusUrl: placed.url ?? null }, at);
          await recordVaultApproval(store, developer.id, order, placed.merchantOrderId, at);
          const paid = await store.recordEvent(
            developer.id,
            id,
            { type: 'payment_confirmed', actor: 'merchant' },
            { now: at, receipt: `vault:${placed.merchantOrderId}` },
          );
          notify(paid);
          const confirmed = await store.recordEvent(developer.id, id, { type: 'merchant_confirmed', actor: 'merchant' }, { now: at });
          notify(confirmed);
          Object.assign(entry, {
            status: 'paid',
            authorization_id: placed.merchantOrderId,
            approval_url: null,
            add_card_url: null,
            verification_url: null,
            kyc_status: null,
            reason: null,
            reply: placed.reply ?? null,
          });
          await rememberVaultPayment(developer.id, id, entry);
          send(response, 200, {
            order_id: id,
            ...entry,
            merchant_order_ref: placed.merchantOrderId,
            next_step: cardThroughStore ? relay(placedNextStep, placed.reply) : placedNextStep,
          });
          return;
        } catch (error) {
          const approvalUrl = error instanceof CommerceError && error.code === 'approval_required' && typeof error.details.approval_url === 'string'
            ? error.details.approval_url
            : null;
          const detailAddCardUrl = error instanceof CommerceError && error.code === 'approval_required' && typeof error.details.add_card_url === 'string'
            ? error.details.add_card_url
            : null;
          const detailVerificationUrl = error instanceof CommerceError && error.code === 'approval_required' && typeof error.details.verification_url === 'string'
            ? error.details.verification_url
            : null;
          const kycStatus = error instanceof CommerceError && error.code === 'approval_required' && typeof error.details.kyc_status === 'string'
            ? error.details.kyc_status
            : null;
          const verificationKind = error instanceof CommerceError && error.code === 'approval_required' && error.details.verification_kind === 'card_allowance'
            ? 'card_allowance' as const
            : kycStatus !== null
              ? 'identity' as const
              : null;
          // Crossmint's own passkey approval: the person verifies the card
          // allowance on the order intent, and the same order is paid once they
          // have. It is a wait on the person, not a failure.
          const orderIntentId = error instanceof CommerceError && error.code === 'approval_required' && typeof error.details.order_intent_id === 'string'
            ? error.details.order_intent_id
            : null;
          if (orderIntentId !== null) {
            // Keep the one allowance on the order so the retry after the person
            // approves resumes it instead of minting a second one.
            const intentTotal = error instanceof CommerceError && error.details.total !== undefined && typeof error.details.total === 'object' && error.details.total !== null
              ? (error.details.total as Money)
              : order.total;
            await store.setCardIntent(developer.id, id, { intentId: orderIntentId, total: intentTotal, at }).catch(() => undefined);
          }
          // No card saved in the Crossmint vault yet: a wait on the person, not a
          // failure. The save flow stores the payment method, and this order is
          // paid after that.
          const saveCard = error instanceof CommerceError && error.code === 'approval_required'
            && error.details.next_action === 'save_card';
          // Crossmint's own pages: the person saves a card or approves the card
          // allowance on a signed link minted here for them, never with an API key.
          const crossmintVault = crossmintVaultOf();
          const addCardUrl = detailAddCardUrl ?? (saveCard && crossmintVault !== null
            ? crossmintCardLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash: order.userRefHash, now: at }).url
            : null);
          const verificationUrl = detailVerificationUrl ?? (orderIntentId !== null && crossmintVault !== null
            ? crossmintVerifyLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash: order.userRefHash, orderIntentId, now: at }).url
            : null);
          // The store's checkout states a different total than the person approved:
          // the caps are re-checked and the new total is recorded (so the old
          // approval no longer covers the order), and nothing is charged until the
          // person approves the new total themselves.
          if (error instanceof CommerceError && error.code === 'approval_changed' && typeof error.details.total === 'object' && error.details.total !== null) {
            const observed = error.details.total as Money;
            if (observed.currency !== order.total.currency) throw error;
            const priced = await repriceOrder(await capsFor(order.userRefHash), developer.id, order, observed, terms, at);
            if (!priced.ok) {
              await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason: priced.message });
              Object.assign(entry, {
                status: 'failed',
                reason: priced.message,
                next_step: `${priced.message[0]?.toUpperCase() ?? ''}${priced.message.slice(1)}. Nothing was charged.`,
              });
              await rememberVaultPayment(developer.id, id, entry);
              send(response, 200, { order_id: id, ...entry });
              return;
            }
            const fresh = await store.order(developer.id, id).catch(() => order);
            const origin = originOf(request);
            const approval = await pendingOrderApproval(fresh, origin) ?? orderApproveLink({
              secret: options.approvalSecret,
              origin,
              userRefHash: fresh.userRefHash,
              orderId: fresh.id,
              termsHash: fresh.termsHash,
              now: at,
            });
            const shown = `${formatMoney(observed)} ${observed.currency}`;
            const approvedShown = `${formatMoney(order.total)} ${order.total.currency}`;
            Object.assign(entry, {
              status: 'awaiting_approval',
              approval_url: approval.url,
              approval_expires_at: approval.expires_at,
              approval_required: true,
              reason: error.message,
              next_step: `The store’s checkout states ${shown}, not the ${approvedShown} the person approved. Send them the order’s approval link as a message of its own so they approve the new total, then call pay_with_vault with this order id again; nothing has been charged.`,
            });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, { order_id: id, ...entry });
            return;
          }
          // The store's bank asked for a one-time code after the card payment was
          // submitted: the person types it into Crossmint's own protected field
          // on Bailey's page and the same checkout finishes the payment once
          // they do. The order stays open and nothing is charged twice.
          if (error instanceof CommerceError && error.code === 'approval_required' && error.details.next_action === 'protected_input') {
            const inputRunId = typeof error.details.run_id === 'string' ? error.details.run_id : null;
            const requestId = typeof error.details.request_id === 'string' ? error.details.request_id : null;
            if (inputRunId !== null && requestId !== null && crossmintVault !== null) {
              await holdQuoteForLink(developer.id, order, terms, at);
              const requestExpiresAt = typeof error.details.expires_at === 'string' ? Date.parse(error.details.expires_at) : NaN;
              const ttlSeconds = Number.isFinite(requestExpiresAt)
                ? Math.min(3600, Math.max(60, Math.floor((requestExpiresAt - at) / 1000)))
                : undefined;
              const codeLink = crossmintCodeLink({
                secret: options.approvalSecret,
                origin: originOf(request),
                userRefHash: order.userRefHash,
                orderId: order.id,
                requestId,
                now: at,
                ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
              });
              const question = typeof error.details.question === 'string' ? error.details.question : null;
              Object.assign(entry, {
                status: 'awaiting_verification',
                verification_url: codeLink.url,
                verification_kind: 'one_time_code' as const,
                verification_state: 'pending',
                order_intent_id: null,
                kyc_status: null,
                approval_url: null,
                add_card_url: null,
                run_id: inputRunId,
                request_id: requestId,
                ...(question === null ? {} : { question }),
                fields: Array.isArray(error.details.fields) ? error.details.fields : [],
                protected_keys: Array.isArray(error.details.protected_keys) ? error.details.protected_keys : [],
                known_answers: error.details.known_answers !== null && typeof error.details.known_answers === 'object' && !Array.isArray(error.details.known_answers)
                  ? (error.details.known_answers as Record<string, unknown>)
                  : {},
                request_expires_at: Number.isFinite(requestExpiresAt) ? new Date(requestExpiresAt).toISOString() : null,
                reason: error.message,
              });
              await rememberVaultPayment(developer.id, id, entry);
              send(response, 200, {
                order_id: id,
                ...entry,
                ...(retrying ? { already: true } : {}),
                next_step: codeNextStep,
              });
              return;
            }
          }
          // The store's checkout asked for details it does not have yet (a billing
          // form that appears after the payment request), or rejected the card and
          // asked how to proceed: a wait on the person, not a failure. The order
          // stays open and the same checkout run keeps the answers the next quote
          // carries.
          if (error instanceof CommerceError && error.code === 'invalid_input' && Array.isArray(error.details.fields)) {
            await holdQuoteForLink(developer.id, order, terms, at);
            const missingKeys = Array.isArray(error.details.missing)
              ? error.details.missing.filter((key): key is string => typeof key === 'string')
              : [];
            const question = typeof error.details.question === 'string' ? error.details.question : null;
            const inputRunId = typeof error.details.run_id === 'string' ? error.details.run_id : null;
            const declined = error.details.payment_declined === true;
            const choices: CardDeclineChoice[] = declined && Array.isArray(error.details.choices)
              ? error.details.choices.flatMap((choice) => {
                  if (choice === null || typeof choice !== 'object') return [];
                  const record = choice as Record<string, unknown>;
                  return typeof record.value === 'string' && record.value !== ''
                    ? [{ value: record.value, label: typeof record.label === 'string' && record.label !== '' ? record.label : record.value }]
                    : [];
                })
              : [];
            const declineMessage = typeof error.details.decline_message === 'string' && error.details.decline_message.trim() !== ''
              ? error.details.decline_message.trim()
              : null;
            const handoffUrl = typeof error.details.handoff_url === 'string' && /^https?:\/\//i.test(error.details.handoff_url)
              ? error.details.handoff_url
              : null;
            // Another card in the vault is one of the ways the checkout offers to
            // proceed after a rejected card: the add-card link is sent as its own
            // message, and the store's own link is handed over for paying there.
            const declinedAddCardUrl = declined && crossmintVault !== null
              ? crossmintCardLink({ secret: options.approvalSecret, origin: originOf(request), userRefHash: order.userRefHash, now: at }).url
              : null;
            const listed = missingKeys.length > 0 ? missingKeys.join(', ') : 'more details';
            const askNext = `The store’s checkout asks for ${listed} before it can be paid. Ask the person for those details, quote the same link again with them in answers { ${missingKeys.map((key) => `"${key}": "..."`).join(', ')} }, then call POST /v1/orders/:id/pay-vault again with this same order id. Nothing was ordered and the order is still open; do not start a new order.`;
            const declineInput = {
              declineMessage,
              question,
              choices,
              handoffUrl,
              addCardUrl: declinedAddCardUrl,
              answerKey: missingKeys[0] ?? 'payment_choice',
            };
            Object.assign(entry, {
              status: 'awaiting_input',
              approval_url: null,
              add_card_url: declinedAddCardUrl,
              verification_url: null,
              kyc_status: null,
              order_intent_id: null,
              fields: error.details.fields,
              missing_fields: missingKeys,
              ...(question === null ? {} : { question }),
              ...(inputRunId === null ? {} : { run_id: inputRunId }),
              reason: error.message,
              next_step: declined ? cardDeclineNext(declineInput) : askNext,
            });
            if (declined) {
              Object.assign(entry, {
                payment_declined: true,
                choices,
                decline_message: declineMessage,
                handoff_url: handoffUrl,
                say_this: cardDeclineSay(declineInput),
              });
            } else {
              delete entry.payment_declined;
              delete entry.choices;
              delete entry.decline_message;
              delete entry.handoff_url;
              delete entry.say_this;
            }
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              ...(retrying ? { already: true } : {}),
            });
            return;
          }
          if (saveCard && orderIntentId === null && approvalUrl === null && addCardUrl === null && kycStatus === null) {
            await holdQuoteForLink(developer.id, order, terms, at);
            Object.assign(entry, {
              status: 'needs_card',
              add_card_url: null,
              approval_url: null,
              verification_url: null,
              kyc_status: null,
              order_intent_id: null,
              reason: 'no card is saved in the vault for this person yet',
            });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              ...(retrying ? { already: true } : {}),
              next_step: 'No card is saved in the vault for this person: the person saves it themselves on the card page, then POST /v1/crossmint/cards with the payment method id that flow returned, then call POST /v1/orders/:id/pay-vault again. Never ask for card details; nothing is ordered before that.',
            });
            return;
          }
          if (orderIntentId !== null && approvalUrl === null && addCardUrl === null && kycStatus === null) {
            await holdQuoteForLink(developer.id, order, terms, at);
            const allowanceReason = error instanceof CommerceError && typeof error.message === 'string' && error.message !== ''
              ? error.message
              : 'The saved card’s network allowance is still waiting. This is a card-allowance check, not an identity check.';
            Object.assign(entry, {
              status: 'awaiting_verification',
              order_intent_id: orderIntentId,
              verification_url: verificationUrl,
              verification_kind: 'card_allowance' as const,
              verification_state: 'pending',
              kyc_status: null,
              approval_url: null,
              add_card_url: null,
              reason: allowanceReason,
            });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              ...(retrying ? { already: true } : {}),
              next_step: verificationUrl !== null
                ? `${allowanceReason} Send this link to the person as a message of its own: it approves the card allowance on the card page, not their identity. Do not call it identity verification. Once they approve it, call POST /v1/orders/:id/pay-vault again. Nothing is ordered before that.`
                : `${allowanceReason} The card page is where they approve the card allowance, not their identity. Do not call it identity verification. Then call POST /v1/orders/:id/pay-vault again.`,
            });
            return;
          }
          if (approvalUrl !== null || addCardUrl !== null || kycStatus !== null) {
            // The link is the person's next step, and it outlives the quote: keep the
            // terms readable while it is open so asking again after they answer can
            // confirm the same cart instead of expiring on them. Adding a card or
            // finishing identity verification takes as long as it takes, so the terms
            // stand for a day rather than the quote's own minutes.
            await holdQuoteForLink(developer.id, order, terms, at);
            const storeReply = error instanceof CommerceError && typeof error.details.reply === 'string' ? error.details.reply : null;
            if (approvalUrl !== null) {
              Object.assign(entry, { status: 'awaiting_approval', approval_url: approvalUrl, add_card_url: null, verification_url: null, kyc_status: null, reason: null, reply: storeReply });
              await rememberVaultPayment(developer.id, id, entry);
              send(response, 200, { order_id: id, ...entry, ...(retrying ? { already: true } : {}), next_step: relay(approvalStep, storeReply) });
              return;
            }
            if (addCardUrl !== null) {
              Object.assign(entry, { status: 'needs_card', add_card_url: addCardUrl, approval_url: null, verification_url: null, kyc_status: null, reason: error instanceof Error ? error.message : null });
              await rememberVaultPayment(developer.id, id, entry);
              send(response, 200, { order_id: id, ...entry, ...(retrying ? { already: true } : {}), next_step: addCardNextStep });
              return;
            }
            Object.assign(entry, {
              status: 'awaiting_verification',
              verification_url: verificationUrl,
              verification_kind: verificationKind ?? 'identity',
              verification_state: kycStatus,
              kyc_status: kycStatus,
              approval_url: null,
              add_card_url: null,
              reason: null,
            });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              ...(retrying ? { already: true } : {}),
              next_step: verificationUrl !== null
                ? verificationNextStep
                : kycStatus === 'pending'
                  ? kycPendingNextStep
                  : kycStatus === 'unread'
                    ? 'The store says the person must finish identity verification, and the provider did not return a page just now. Do not say their status is unknown. Call POST /v1/orders/:id/pay-vault again to retry; nothing was ordered.'
                    : kycUnknownNextStep,
            });
            return;
          }
          if (error instanceof CommerceError && error.code === 'conflict' && error.details.lease_lost === true) {
            Object.assign(entry, { status: 'pending', reason: error.message });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              next_step: 'This payment lost its lease before the store was charged. Call pay-vault with this order id again. Nothing was charged by this attempt.',
            });
            return;
          }
          const stillPreparing = error instanceof CommerceError && error.code === 'store_unavailable' && error.details.pending === true;
          if (error instanceof CommerceError && (error.code === 'outcome_unknown' || stillPreparing)) {
            // The vault's own rule paid and the store is placing the order, or the
            // store's checkout is still preparing: no link to send, no order number
            // yet, and nothing to ask the person again.
            const placingReply = typeof error.details.reply === 'string' ? error.details.reply : null;
            const runId = typeof error.details.run_id === 'string' ? error.details.run_id : null;
            Object.assign(entry, { status: 'placing', reason: null, reply: placingReply, ...(runId === null ? {} : { run_id: runId }) });
            await rememberVaultPayment(developer.id, id, entry);
            send(response, 200, {
              order_id: id,
              ...entry,
              next_step: relay(
                stillPreparing
                  ? 'The store is still preparing the checkout. Call pay_with_vault with this order id again in a few seconds to read the outcome; do not ask the person to approve again.'
                  : 'The store is placing the order. Call pay_with_vault with this order id again in a few seconds to read the outcome; do not ask the person to approve again.',
                placingReply,
              ),
            });
            return;
          }
          Object.assign(entry, { status: 'failed', reason: error instanceof Error ? error.message : 'the store did not place the order' });
          await rememberVaultPayment(developer.id, id, entry);
          // A buy that failed before anything was placed ends this order: nothing
          // more will be paid for it, so what it held against the person's caps is
          // released. Only an outcome the store is still deciding keeps its hold.
          if (order.status === 'awaiting_user' && !(error instanceof CommerceError && error.code === 'outcome_unknown')) {
            const failed = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason: error instanceof Error ? error.message : 'the store did not place the order' }).catch(() => null);
            if (failed) notify(failed);
          }
          throw error;
        } finally {
          clearInterval(vaultRenew);
          await store.releaseOrderLease(id, PAY_LEASE, vaultOwner).catch(() => undefined);
        }
      }
      const checkouts = options.vaultCheckouts ?? null;
      if (!checkouts) throw new CommerceError('rail_unavailable', 'this deployment has no vault card rail configured');
      const vaultUser = await store.vaultUser(order.userRefHash);
      if (!vaultUser) {
        throw new CommerceError('approval_required', 'no card is stored in the vault for this person yet; send them the vault link first', { vault: 'agentcard' });
      }
      const provider = options.provider;
      if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to drive a store with');
      if (!order.checkoutUrl) throw new CommerceError('merchant_unsupported', 'this order has no store page to drive');
      if (terms.mode !== 'browser') throw new CommerceError('merchant_unsupported', 'this order is not a browser order');
      const address = readDeliveryAddress(body.address);

      const started = (options.vaultPay ?? payOrderWithVault)({
        provider,
        checkouts,
        order,
        vaultUserId: vaultUser.userId,
        variantId: terms.itemId,
        address,
      });
      const entry: VaultPaymentView = {
        status: 'starting',
        authorization_id: null,
        approval_url: null,
        amount_display: null,
        expires_at: null,
        charged_amount: null,
        charged_kind: null,
        reason: null,
      };
      await rememberVaultPayment(developer.id, id, entry);
      // The run outlives this response: its outcome is recorded on the order when it
      // lands, so the order carries the payment even if nobody asks again.
      void started.decision
        .then(async (decided) => {
          const paid = decided.outcome === 'paid' && decided.replayed;
          Object.assign(entry, {
            status: paid ? 'paid' : decided.outcome,
            authorization_id: decided.authorizationId || entry.authorization_id,
            charged_amount: decided.chargedAmount,
            charged_kind: decided.chargedKind,
            reason: decided.reason,
          });
          await rememberVaultPayment(developer.id, id, entry);
          try {
            if (paid) {
              await recordVaultApproval(store, developer.id, order, decided.authorizationId, now());
              const next = await store.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, {
                now: now(),
                receipt: `vault:${decided.authorizationId}`,
              });
              notify(next);
            } else {
              const next = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: now(), reason: 'the vault did not approve the payment; nothing was charged' });
              notify(next);
            }
          } catch {
            // The order had already moved on; the payment's own state is still here.
          }
        })
        .catch(() => undefined);

      let capture;
      try {
        capture = await started.capture;
      } catch (error) {
        Object.assign(entry, {
          status: 'failed',
          reason: error instanceof Error ? error.message : 'the checkout could not be paid with the vault card',
        });
        await rememberVaultPayment(developer.id, id, entry);
        // The checkout never started, so nothing was paid and the order is still the
        // person's to pay another way. Failing it here would release the hold and
        // leave them with no order to finish.
        throw error;
      }
      Object.assign(entry, {
        authorization_id: capture.authorizationId,
        approval_url: capture.approvalUrl,
        amount_display: capture.amountDisplay,
        expires_at: capture.expiresAt,
        status: entry.status === 'starting' ? (capture.approvalUrl ? 'awaiting_approval' : 'approved') : entry.status,
      });
      await rememberVaultPayment(developer.id, id, entry);
      send(response, 200, {
        order_id: id,
        ...entry,
        next_step: capture.approvalUrl
          ? approvalNextStep
          : 'The vault did not ask for an approval on this purchase; read this payment for the outcome.',
      });
      return;
    }

    // Paying a merchant's own transfer instruction: the checkout page states an
    // account, the order states the amount, and the rail moves exactly that from
    // the platform's balance. One reference per order, so a retry of this call is
    // the same payout rather than a second one.
    const payTransferMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/pay-transfer$/.exec(path);
    if (payTransferMatch && method === 'POST') {
      const id = payTransferMatch[1] as string;
      const body = await readBody(request);
      const order = await store.order(developer.id, id);
      assertOrderOwner(order, body.user_ref, true);
      const payout = options.payout;
      if (!payout) throw new CommerceError('rail_unavailable', 'no payout rail is configured, so this order cannot be paid by transfer');
      if (!approvalCovers(order)) {
        throw new CommerceError('approval_required', 'the person has not approved this order yet');
      }
      if (order.total.currency !== 'NGN') {
        throw new CommerceError('merchant_unsupported', 'the payout rails settle in naira only', { currency: order.total.currency });
      }
      const bank_code = String(body.bank_code ?? '').trim();
      const account_number = String(body.account_number ?? '').trim();
      if (!/^\d{3,6}$/.test(bank_code)) {
        throw new CommerceError('invalid_input', 'pass bank_code: the processor code for the merchant bank');
      }
      if (!/^\d{10}$/.test(account_number)) {
        throw new CommerceError('invalid_input', 'pass account_number: the ten digits the checkout stated');
      }
      const account_name = typeof body.account_name === 'string' && body.account_name.trim() !== '' ? body.account_name.trim() : undefined;
      const heldNextStep = (needsOtp: boolean) =>
        needsOtp
          ? 'The rail is holding the transfer for a one-time code: the person completes it with their bank or the processor, then call pay-transfer again to verify; nothing is marked paid until the rail says paid.'
          : 'The rail has not confirmed the transfer yet; call pay-transfer again to check its status. Nothing is marked paid until the rail says paid.';
      const transferView = (prior: StoredPayout) => ({
        rail: prior.rail,
        reference: prior.reference,
        transfer_id: prior.id,
        needs_otp: prior.needsOtp,
      });
      // A rail saying "paid" is never enough on its own: the order has to record
      // the payment for the answer to say paid. An order that is already paid
      // (or placed) counts; a failed or cancelled one is reported as it is.
      const confirmPaid = async (prior: StoredPayout): Promise<{ ok: boolean; status: string }> => {
        const latest = await store.order(developer.id, id);
        if (orderPaidOnRecord(latest)) return { ok: true, status: latest.status };
        if (latest.status !== 'awaiting_user') return { ok: false, status: latest.status };
        const next = await store.recordEvent(developer.id, id, { type: 'payment_confirmed', actor: 'rail' }, {
          now: at,
          receipt: `transfer:${prior.id ?? prior.reference}`,
        }).catch(() => null);
        if (next === null) {
          const fresh = await store.order(developer.id, id).catch(() => latest);
          return { ok: orderPaidOnRecord(fresh), status: fresh.status };
        }
        notify(next);
        return { ok: true, status: next.status };
      };
      // A terminal order stays terminal: a failed payout on an order that already
      // ended is not recorded again and never leaves it waiting on the person.
      const recordFailed = async (reason: string): Promise<string> => {
        const latest = await store.order(developer.id, id);
        if (latest.status !== 'awaiting_user') return latest.status;
        const next = await store.recordEvent(developer.id, id, { type: 'failed', actor: 'rail' }, { now: at, reason }).catch(() => null);
        if (next !== null) notify(next);
        return next?.status ?? latest.status;
      };
      // A payout already sent for this order is never sent again: the rail is
      // asked what became of it, and a different account is refused outright.
      const answerExisting = async (prior: StoredPayout): Promise<void> => {
        if (prior.bank !== bank_code || prior.accountNumber !== account_number) {
          throw new CommerceError('conflict', 'this order already has a payout to another account; nothing was sent');
        }
        if (prior.status === 'paid') {
          throw new CommerceError('conflict', 'this order is already paid; a payout would be a second one');
        }
        if (prior.status === 'failed') {
          throw new CommerceError('conflict', 'the payout for this order failed; it cannot be sent again');
        }
        if (prior.id === null) {
          // A claim with no processor id cannot be read by id, so the rail is
          // asked by the reference the payout was sent with before anything is
          // decided: money may have moved even when the call that sent it never
          // answered. Only the rail's own verdict pays or fails the order; an
          // unverifiable claim is never failed on a guess.
          const byReference = typeof payout.statusByReference === 'function'
            ? await payout.statusByReference(prior.reference).catch(() => 'unknown' as const)
            : 'unknown' as const;
          if (byReference === 'paid') {
            await store.recordPayout(developer.id, id, { ...prior, status: 'paid', updatedAt: at }, at);
            const confirmed = await confirmPaid(prior);
            if (!confirmed.ok) {
              throw new CommerceError('conflict', `the rail reports the transfer as paid, but this order is ${confirmed.status} and was not marked paid; check it before saying anything was paid`, {
                order_id: id,
                order_status: confirmed.status,
                transfer: transferView(prior),
              });
            }
            send(response, 200, {
              order_id: id,
              status: 'paid',
              transfer: transferView(prior),
              next_step: 'The rail confirmed the transfer by the reference it was sent with; this order is paid. Nothing else to do.',
            });
            return;
          }
          if (byReference === 'failed') {
            await store.recordPayout(developer.id, id, { ...prior, status: 'failed', updatedAt: at }, at);
            const status = await recordFailed('the payout rail refused the transfer; nothing was paid');
            send(response, 200, {
              order_id: id,
              status: status === 'failed' ? 'failed' : 'pending',
              transfer: transferView(prior),
              next_step: status === 'failed'
                ? 'The rail refused the transfer; this order is failed. Nothing was paid.'
                : `The rail refused the transfer, but this order is ${status}; read the order before saying anything was paid.`,
            });
            return;
          }
          if (byReference === 'pending' || at - prior.createdAt < PAYOUT_CLAIM_TTL_MS) {
            send(response, 200, {
              order_id: id,
              status: 'pending',
              transfer: transferView(prior),
              next_step: byReference === 'pending'
                ? 'The rail knows this payout and says it is still processing. Call pay-transfer again in a few seconds to read the outcome; nothing is sent twice.'
                : 'A payout for this order was sent but the rail has not given an id to verify it. Call pay-transfer again in a few seconds to reconcile it; nothing is sent twice.',
            });
            return;
          }
          // Past the claim window and the rail has no record of the reference
          // yet: the money may still move, so the order is never failed on a
          // guess. It stays open for the person to cancel or the processor to
          // be checked, and the rail is asked again on the next call.
          send(response, 200, {
            order_id: id,
            status: 'pending',
            transfer: transferView(prior),
            next_step: 'A payout for this order was sent without a processor id and the rail has no record of its reference yet, so whether the money moved is unknown. Nothing was marked paid or failed: check with the processor before paying the merchant another way, or cancel the order. Nothing is sent twice.',
          });
          return;
        }
        // A processor id only means something to the rail that issued it: a
        // deployment that pays through another rail cannot verify it, and asks
        // nothing of the wrong processor.
        if (prior.rail !== payout.id) {
          throw new CommerceError('conflict', `the payout for this order was sent on ${prior.rail}, and this deployment pays through ${payout.id}; it cannot be verified here`, {
            payout_rail: prior.rail,
            transfer_id: prior.id,
          });
        }
        const outcome = await payout.status(prior.id);
        if (outcome === 'paid') {
          await store.recordPayout(developer.id, id, { ...prior, status: 'paid', updatedAt: at }, at);
          const confirmed = await confirmPaid(prior);
          if (!confirmed.ok) {
            throw new CommerceError('conflict', `the rail reports the transfer as paid, but this order is ${confirmed.status} and was not marked paid; check it before saying anything was paid`, {
              order_id: id,
              order_status: confirmed.status,
              transfer: transferView(prior),
            });
          }
          send(response, 200, {
            order_id: id,
            status: 'paid',
            transfer: transferView(prior),
            next_step: 'The rail confirmed the transfer; this order is paid. Nothing else to do.',
          });
          return;
        }
        if (outcome === 'failed') {
          await store.recordPayout(developer.id, id, { ...prior, status: 'failed', updatedAt: at }, at);
          const status = await recordFailed('the payout rail refused the transfer; nothing was paid');
          send(response, 200, {
            order_id: id,
            status: status === 'failed' ? 'failed' : 'pending',
            transfer: transferView(prior),
            next_step: status === 'failed'
              ? 'The rail refused the transfer; this order is failed. Nothing was paid.'
              : `The rail refused the transfer, but this order is ${status}; read the order before saying anything was paid.`,
          });
          return;
        }
        send(response, 200, {
          order_id: id,
          status: 'pending',
          transfer: transferView(prior),
          next_step: heldNextStep(prior.needsOtp),
        });
      };
      // A payout already sent is checked with the rail whatever the order says:
      // an order that ended while its transfer settled still has money moving,
      // and the rail's answer is recorded rather than parked.
      if (order.payout) {
        await answerExisting(order.payout);
        return;
      }
      // Checked after the instruction is well-formed: a malformed account is the
      // caller's mistake whatever the order says.
      if (order.status === 'paid') {
        throw new CommerceError('conflict', 'this order is already paid; a payout would be a second one');
      }
      if (order.status !== 'awaiting_user') {
        throw new CommerceError('conflict', `this order is ${order.status}; nothing can be paid on it`);
      }
      // One payout at a time per order: the in-process claim refuses a second
      // request in the same moment, and the durable claim below refuses a second
      // instance or a retry after a crash.
      if (payTransferStarts.has(id)) {
        throw new CommerceError('conflict', 'a payout for this order is already in flight; nothing was sent twice');
      }
      payTransferStarts.add(id);
      try {
        const reference = `payout_${id}`;
        const claim: StoredPayout = {
          rail: payout.id,
          reference,
          id: null,
          bank: bank_code,
          accountNumber: account_number,
          accountName: account_name ?? null,
          amount: order.total,
          status: 'pending',
          needsOtp: false,
          createdAt: at,
          updatedAt: at,
        };
        // Written before the rail is called: a crash between the rail call and
        // the record leaves a claim with no processor id, which is never sent
        // again rather than assumed unsent.
        if (!(await store.claimPayout(developer.id, id, claim, at))) {
          const fresh = await store.order(developer.id, id);
          if (fresh.payout) {
            await answerExisting(fresh.payout);
            return;
          }
          throw new CommerceError('conflict', `this order is ${fresh.status}; nothing can be paid on it`);
        }
        let result: Awaited<ReturnType<typeof payout.pay>>;
        try {
          result = await payout.pay({
            bank: bank_code,
            accountNumber: account_number,
            ...(account_name ? { accountName: account_name } : {}),
            amount: order.total,
            reference,
            reason: `${order.merchant} ${order.title}`.slice(0, 100),
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'the payout rail did not answer';
          // A refusal the rail itself stated (a 4xx, or an account it named as
          // wrong) means no transfer was created: the claim is recorded failed and
          // the order ends. Anything else is an unanswered call: the transfer may
          // or may not have been sent, so the claim stays with no processor id and
          // is never sent again; a later call reconciles it.
          const statedRefusal = error instanceof CommerceError && (
            error.code === 'invalid_input'
            || error.code === 'merchant_unsupported'
            || (error.code === 'rail_unavailable' && typeof error.details.status === 'number' && error.details.status >= 400 && error.details.status < 500)
          );
          if (statedRefusal) {
            await store.recordPayout(developer.id, id, { ...claim, status: 'failed', updatedAt: at }, at);
            const status = await recordFailed(reason);
            send(response, 200, {
              order_id: id,
              status: status === 'failed' ? 'failed' : 'pending',
              transfer: transferView(claim),
              reason,
              next_step: status === 'failed'
                ? `The payout rail refused the transfer (${reason}); this order is failed. Nothing was paid.`
                : `The payout rail refused the transfer (${reason}), but this order is ${status}; read the order before saying anything was paid.`,
            });
            return;
          }
          send(response, 200, {
            order_id: id,
            status: 'pending',
            transfer: transferView(claim),
            reason,
            next_step: 'The payout rail did not answer, so whether the transfer was sent is unknown. Call pay-transfer again in a few seconds to reconcile it; nothing is sent twice.',
          });
          return;
        }
        const recorded: StoredPayout = {
          ...claim,
          id: result.id,
          status: result.status === 'paid' ? 'paid' : result.status === 'failed' ? 'failed' : 'pending',
          needsOtp: result.needsOtp,
          updatedAt: at,
        };
        await store.recordPayout(developer.id, id, recorded, at);
        if (result.status === 'paid') {
          const confirmed = await confirmPaid(recorded);
          if (!confirmed.ok) {
            throw new CommerceError('conflict', `the rail reports the transfer as paid, but this order is ${confirmed.status} and was not marked paid; check it before saying anything was paid`, {
              order_id: id,
              order_status: confirmed.status,
              transfer: transferView(recorded),
            });
          }
          send(response, 200, {
            order_id: id,
            status: 'paid',
            transfer: transferView(recorded),
            next_step: 'The rail confirmed the transfer; this order is paid. Nothing else to do.',
          });
          return;
        }
        if (result.status === 'failed') {
          const status = await recordFailed('the payout rail refused the transfer; nothing was paid');
          send(response, 200, {
            order_id: id,
            status: status === 'failed' ? 'failed' : 'pending',
            transfer: { ...transferView(recorded), ...(result.message ? { message: result.message } : {}) },
            next_step: status === 'failed'
              ? 'The rail refused the transfer; this order is failed. Nothing was paid.'
              : `The rail refused the transfer, but this order is ${status}; read the order before saying anything was paid.`,
          });
          return;
        }
        send(response, 200, {
          order_id: id,
          status: result.status,
          transfer: {
            ...transferView(recorded),
            ...(result.message ? { message: result.message } : {}),
          },
          next_step: heldNextStep(result.needsOtp),
        });
      } finally {
        payTransferStarts.delete(id);
      }
      return;
    }

    // Placing an order the store pays from the person's own account. The person has
    // approved the ceiling; this is the step they approved, and the store's app asks
    // them for their PIN to release the money.
    const placeOrderMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/place$/.exec(path);
    if (placeOrderMatch && method === 'POST') {
      const id = placeOrderMatch[1] as string;
      const body = await readBody(request);
      const order = await store.order(developer.id, id);
      assertOrderOwner(order, body.user_ref, true);
      assertOpen(order, 'be placed');
      const placeAdapter = options.registry.get(order.merchant);
      if (placeAdapter.selfPays === true) {
        throw new CommerceError('merchant_unsupported', 'this cinema takes payment on its own page: call pay-card for the vault card or place-transfer for the bank account details', {
          order_id: id,
        });
      }
      // Jumia and Konga are paid by the person on the store's own page: the cart is
      // filled in their session and they log in and pay there. No approval page of
      // ours stands in front of it.
      const storeHandoff = order.merchant === 'konga' || order.merchant === 'jumia';
      if (order.merchantOrderRef) {
        send(response, 200, {
          order_id: id,
          status: storeHandoff ? 'awaiting_payment' : 'placed',
          merchant_order_ref: order.merchantOrderRef,
          ...(storeHandoff && order.statusUrl ? { cart_url: order.statusUrl } : {}),
          already: true,
          next_step: storeHandoff
            ? 'The cart is already filled at the store; send the person the cart link to log in and pay there. Nothing is paid until they do.'
            : 'This order is already placed at the store; the same number pays it.',
        });
        return;
      }
      const terms = await store.quoteForOrder(developer.id, order.quoteId);
      if (terms === null) throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
      if (terms.mode !== 'handoff') {
        throw new CommerceError('merchant_unsupported', 'this order is not one the store pays from the person own account');
      }
      const adapter = options.registry.get(order.merchant);
      // Konga and Jumia hand the cart to the person. Crossmint charges the vault
      // card inside startOrder, so that place is a charge and needs the same
      // passkey approval and signed consent as pay-card.
      const chargesOnPlace = order.merchant === 'crossmint';
      if (chargesOnPlace) requireOrderApproval(order, originOf(request), 'place');
      const consent = chargesOnPlace ? cardConsentFor(order, at) : undefined;
      const placed = await viaQueue(order.merchant, () => adapter.startOrder(
        {
          terms,
          approvalUrl: `${originOf(request)}/approve?order=${id}`,
          maxSpend: order.maxSpend,
          userRefHash: order.userRefHash,
          ...(chargesOnPlace
            ? {
                orderId: order.id,
                termsHash: order.termsHash,
                approvedTotal: order.total,
                ...(consent === undefined ? {} : { cardConsent: consent }),
              }
            : {}),
        },
        orderContext(order),
      ));
      await store.setMerchantPlaced(id, { ref: placed.merchantOrderId, statusUrl: placed.url ?? null }, at);
      if (storeHandoff) {
        const label = order.merchant === 'konga' ? 'Konga' : 'Jumia';
        send(response, 200, {
          order_id: id,
          status: 'awaiting_payment',
          merchant_order_ref: placed.merchantOrderId,
          ...(placed.url ? { cart_url: placed.url } : {}),
          next_step: `The cart is filled at ${label}. Send this cart link to the person as a message of its own: they log in to ${label} and pay there. Nothing is paid until they do; do not say it is paid until the order says paid.`,
        });
        return;
      }
      // The store took the money and created the order in one step, so both events
      // are true at once: the merchant is the witness to the payment, and to the
      // order it made. The state machine still walks them in order.
      const paid = await store.recordEvent(
        developer.id,
        id,
        { type: 'payment_confirmed', actor: 'merchant' },
        { now: at, receipt: `${order.merchant}:${placed.merchantOrderId}` },
      );
      notify(paid);
      const confirmed = await store.recordEvent(developer.id, id, { type: 'merchant_confirmed', actor: 'merchant' }, { now: at });
      notify(confirmed);
      send(response, 200, {
        order_id: id,
        status: 'placed',
        merchant_order_ref: placed.merchantOrderId,
        ...(placed.url ? { status_url: placed.url } : {}),
        next_step: 'The order is placed and pays from the person own store account. Tell them to expect the store app to ask for their PIN to release the money, and give them the order number.',
      });
      return;
    }

    // The last step of a person-paid transfer: drive the store's own checkout to its
    // transfer step, place the order so it has a number, and hand that number back.
    // Placing an order pays nothing; the person sends the money from their own bank.
    const placeTransferMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/place-transfer$/.exec(path);
    if (placeTransferMatch && method === 'POST') {
      const id = placeTransferMatch[1] as string;
      const body = await readBody(request);
      const order = await store.order(developer.id, id);
      assertOrderOwner(order, body.user_ref, true);
      assertOpen(order, 'be placed');
      // A browser store order has no adapter: its merchant is the store's own host.
      const adapter = options.registry.has(order.merchant) ? options.registry.get(order.merchant) : null;
      // A cinema takes payment on its own page: the booking is created there and
      // the account details that page states are handed to the person. No approval
      // page of ours stands in front of it.
      if (adapter !== null && adapter.selfPays === true && typeof adapter.placeTransfer === 'function') {
        const terms = await store.quoteForOrder(developer.id, order.quoteId);
        if (terms === null) throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
        let driven: Awaited<ReturnType<NonNullable<typeof adapter.placeTransfer>>>;
        try {
          driven = await viaQueue(order.merchant, () => adapter.placeTransfer!(order, orderContext(order), terms));
        } catch (error) {
          // A booking the cinema already numbered stays on the order even when the
          // account could not be read: a retry reads that same page, never a second booking.
          if (error instanceof CommerceError) {
            const ref = typeof error.details.merchant_order_ref === 'string' ? error.details.merchant_order_ref : null;
            const statusUrl = typeof error.details.status_url === 'string' ? error.details.status_url : null;
            if (ref !== null || statusUrl !== null) {
              await store.setMerchantPlaced(id, { ref, statusUrl }, at).catch(() => undefined);
            }
          }
          throw error;
        }
        await store.setMerchantPlaced(id, { ref: driven.placed.orderNumber, statusUrl: driven.placed.statusUrl }, at);
        // A cinema that hands its own payment page to the person: the booking is
        // made and the review basket link is sent to them to pay on.
        if (driven.handoff) {
          const amount = driven.handoff.amount;
          if (amount.currency !== order.total.currency) {
            throw new CommerceError('approval_changed', `the cinema checkout states ${amount.currency}, not the ${order.total.currency} quoted`, {
              approved: order.total,
              observed: amount,
            });
          }
          if (amount.units > order.maxSpend.units) {
            throw new CommerceError('spend_cap', `the cinema checkout wants ${formatMoney(amount)}, above the ${formatMoney(order.maxSpend)} the person approved`, {
              amount: formatMoney(amount),
              ceiling: formatMoney(order.maxSpend),
            });
          }
          if (amount.units !== order.total.units) {
            const priced = await repriceOrder(await capsFor(order.userRefHash), developer.id, order, amount, terms, at);
            if (!priced.ok) throw new CommerceError('spend_cap', priced.message, { amount, ...(priced.breach === undefined ? {} : { breach: priced.breach }) });
          }
          send(response, 200, {
            order_id: id,
            status: 'awaiting_payment',
            merchant_order_ref: driven.placed.orderNumber,
            status_url: driven.placed.statusUrl,
            payment_url: driven.handoff.url,
            confirmed: driven.placed.confirmed,
            next_step: isGenesisTerms(terms)
              ? 'Send payment_url to the person as a message of its own: they pick seats and pay on Genesis’s own payment page by card. There is no passkey step. Nothing is paid until they do; do not say it is paid until the order says paid.'
              : 'Send this payment page link to the person as a message of its own. They confirm and pay there by card or bank transfer; nothing is paid until they do. Do not say it is paid until the order says paid.',
          });
          return;
        }
        // The approved ceiling is the person's number: a checkout that grew past it
        // is refused before any instruction is handed out.
        const amount = driven.instruction!.amount;
        if (amount.currency !== order.total.currency) {
          throw new CommerceError('approval_changed', `the cinema checkout states ${amount.currency}, not the ${order.total.currency} quoted`, {
            approved: order.total,
            observed: amount,
          });
        }
        if (amount.units > order.maxSpend.units) {
          throw new CommerceError('spend_cap', `the cinema checkout wants ${formatMoney(amount)}, above the ${formatMoney(order.maxSpend)} the person approved`, {
            amount: formatMoney(amount),
            ceiling: formatMoney(order.maxSpend),
          });
        }
        if (amount.units !== order.total.units) {
          // The cinema's own basket states the final total (a booking fee, for one):
          // the caps are re-checked and the new total's terms are bound before the
          // account details are handed out.
          const priced = await repriceOrder(await capsFor(order.userRefHash), developer.id, order, amount, terms, at);
          if (!priced.ok) throw new CommerceError('spend_cap', priced.message, { amount, ...(priced.breach === undefined ? {} : { breach: priced.breach }) });
        }
        send(response, 200, {
          order_id: id,
          status: 'awaiting_payment',
          merchant_order_ref: driven.placed.orderNumber,
          status_url: driven.placed.statusUrl,
          confirmed: driven.placed.confirmed,
          instruction: driven.instruction,
          next_step: 'Hand the person the bank, the account name, the account number and the amount exactly as returned. They pay it from their own bank app; this service never moves the money. Never send the payment page link.',
        });
        return;
      }
      if (order.merchantOrderRef) {
        send(response, 200, {
          order_id: id, status: 'awaiting_payment', merchant_order_ref: order.merchantOrderRef,
          already: true, next_step: 'This order is already placed at the store; the same number pays it.',
        });
        return;
      }
      const provider = options.provider;
      if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to drive a store with');
      if (!order.checkoutUrl) throw new CommerceError('merchant_unsupported', 'this order has no store page to drive');
      const terms = await store.quoteForOrder(developer.id, order.quoteId);
      if (terms === null) throw new CommerceError('quote_expired', 'the quote expired; prepare a fresh quote');
      if (terms.mode !== 'browser') throw new CommerceError('merchant_unsupported', 'this order is not a browser order');
      const address = readDeliveryAddress(body.address);
      const origin = new URL(order.checkoutUrl).origin;
      const driven = await provider.run(
        {
          userId: order.userRefHash, city: order.city, device: order.device,
          allowlist: [new URL(order.checkoutUrl).hostname],
          saveSession: true,
        },
        async (run) => {
          const reached = await reachCardForm(run, {
            origin, variantId: terms.itemId, address, quantity: order.quantity,
            ...(address.email ? { email: address.email } : {}),
          });
          if (reached.ready !== 'card_form' && reached.ready !== 'payment_choice') {
            throw new CommerceError('store_unavailable', `the checkout stopped at its ${reached.ready} step: ${'reason' in reached ? reached.reason : 'no payment step'}`);
          }
          const instruction = await choosePayment(run, { amount: order.total, prefer: 'transfer' });
          if (instruction.kind !== 'transfer') {
            throw new CommerceError('merchant_unsupported', `${instruction.method} needs a card, so nothing was placed`, { method: instruction.method });
          }
          // The approved ceiling is the person's number: a checkout that grew past
          // it is refused before the store is asked to place anything.
          if (instruction.amount.units > order.maxSpend.units) {
            throw new CommerceError('spend_cap', `the checkout wants ${formatMoney({ currency: order.total.currency, units: instruction.amount.units })}, above the ${formatMoney(order.maxSpend)} the person approved`, {
              amount: formatMoney({ currency: order.total.currency, units: instruction.amount.units }),
              ceiling: formatMoney(order.maxSpend),
            });
          }
          const placed = await completeTransferOrder(run);
          return { instruction, placed };
        },
      );
      const orderNumber = driven.placed.orderNumber;
      await store.setMerchantPlaced(id, { ref: orderNumber, statusUrl: driven.placed.statusUrl }, at);
      send(response, 200, {
        order_id: id,
        status: 'awaiting_payment',
        merchant_order_ref: orderNumber,
        status_url: driven.placed.statusUrl,
        confirmed: driven.placed.confirmed,
        instruction: driven.instruction,
        next_step: 'Hand the person the bank, the account number, the amount and this order number. They pay it from their own bank app with that reference; this service never moves the money.',
      });
      return;
    }

    const readOrderMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})$/.exec(path);
    if (readOrderMatch && method === 'GET') {
      const order = await store.order(developer.id, readOrderMatch[1] as string);
      const approval = await pendingOrderApproval(order, originOf(request));
      const vaultRun = vaultStateFor(order, originOf(request), at);
      send(response, 200, {
        ...orderView(order, await cardApprovalNeeded(order), cardStateFor(order)),
        ...(approval === null ? {} : { approval_url: approval.url, approval_expires_at: approval.expires_at }),
        ...(vaultRun?.verification_url ? { verification_url: vaultRun.verification_url } : {}),
        ...(vaultRun?.verification_kind ? { verification_kind: vaultRun.verification_kind } : {}),
        ...(vaultRun?.verification_state ? { verification_state: vaultRun.verification_state } : vaultRun?.kyc_status ? { verification_state: vaultRun.kyc_status } : {}),
        merchant_order_ref: order.merchantOrderRef,
        status_url: order.statusUrl,
        checkout_url: order.checkoutUrl,
        next_step: order.statusUrl
          ? 'POST /v1/orders/:id/observe reads the store’s own order page and advances this order when it says so'
          : 'the store offered no order page, so its confirmation email is the only witness to dispatch',
      });
      return;
    }

    const observeMatch = /^\/v1\/orders\/(ord_[0-9a-f]{24})\/observe$/.exec(path);
    if (observeMatch && method === 'POST') {
      const id = observeMatch[1] as string;
      const body = await readBody(request);
      const observedAt = Number(body.observed_at ?? at);
      const signature = String(request.headers['x-worker-signature'] ?? '');
      const assertion = JSON.stringify({ order_id: id, scope: 'observe', observed_at: observedAt });
      // The worker has no API key and proves itself with a signature; a developer
      // reaching this line is already authenticated. A signature that is present
      // and does not verify is still refused, so neither path is a way in.
      if (signature && !verify(options.approvalSecret, assertion, signature, at, APPROVAL_WINDOW_SECONDS)) {
        throw new CommerceError('unauthorized', 'worker assertion is not valid');
      }
      const paymentUrl = typeof body.payment_url === 'string' ? body.payment_url.trim() : '';
      // The order has to belong to this developer before any page is written.
      // A write by id alone would let one developer point another's order at a
      // payment page, and the worker would then treat that page as theirs.
      await store.order(developer.id, id);
      if (paymentUrl !== '') {
        if (!paymentWatchUrl(paymentUrl)) {
          throw new CommerceError('invalid_input', 'a payment watch only reads a Nomba or Paystack checkout page');
        }
        await store.rememberPaymentPage(developer.id, id, paymentUrl, observedAt);
      }
      const order = await store.order(developer.id, id);
      // A placed or shipped order stays observable: watching it is how the store's
      // later words — dispatched, delivered — reach the person at all.
      if (!['awaiting_user', 'paid', 'placed', 'shipped'].includes(order.status)) {
        throw new CommerceError('conflict', `a ${order.status} order is not observed`);
      }
      // A browser order has no adapter to ask: the store's own order page is the
      // witness, because the person paid it directly and nothing passed through us.
      // A Nomba or Paystack checkout is read from the status that page polls, so
      // it does not need a browser and its address is not sent to the person.
      // A store handoff (Jumia, Konga) keeps the cart link as its status URL, which
      // is not an order page: the store's own account page is asked instead.
      const storeHandoffOrder = order.merchantOrderRef?.startsWith('cart_') === true;
      if (order.statusUrl && !storeHandoffOrder) {
        const watchingPayment = paymentWatchUrl(order.statusUrl);
        const provider = options.provider;
        if (!watchingPayment && !provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to read an order page with');
        // The same reader the worker's schedule uses, so a caller's look and a
        // tick agree — and both stamp the order, so neither is read again for free.
        const found = await observeBrowserOrder({
          store,
          ...(provider ? { provider } : {}),
          ...(options.readPayment ? { readPayment: options.readPayment } : {}),
          developerId: developer.id,
          order,
          now: observedAt,
        });
        if (found.advanced.length > 0) notify(found.order);
        send(response, 200, {
          ...orderView(found.order, await cardApprovalNeeded(found.order)),
          merchant_order_ref: found.order.merchantOrderRef,
          status_url: found.order.statusUrl,
          observed: {
            paid: found.observed.paid,
            placed: found.observed.placed,
            shipped: found.observed.shipped,
            delivered: found.observed.delivered,
            unsuccessful: found.observed.unsuccessful,
            tracking: found.observed.tracking,
            carrier: found.observed.carrier,
            evidence: found.observed.evidence,
          },
          advanced: found.advanced,
        });
        return;
      }
      const result = await reconcileOrder(
        {
          store,
          registry: options.registry,
          userSalt: options.userSalt,
          ...(options.queue ? { queue: options.queue } : {}),
          now: () => at,
          onUpdate: (next) => notify(next),
        },
        developer.id,
        id,
        orderContext(order),
        client,
      );
      if (result.kind === 'nothing') {
        throw new CommerceError('not_found', 'the merchant shows no order yet; nothing was advanced');
      }
      if (result.kind === 'mismatch') {
        throw new CommerceError('approval_changed', 'the merchant order total differs from the approved total', {
          approved: order.total,
          observed: result.observed,
        });
      }
      send(response, 200, {
        ...orderView(result.order, await cardApprovalNeeded(result.order), cardStateFor(result.order)),
        evidence: result.kind === 'advanced' ? result.evidence : null,
      });
      return;
    }

    const match = /^\/v1\/orders\/(ord_[0-9a-f]{24})(\/cancel|\/transfer)?$/.exec(path);
    if (match) {
      const id = match[1] as string;
      const action = match[2] ?? '';

      if (method === 'GET' && action === '') {
        const order = await store.order(developer.id, id);
        const approval = await pendingOrderApproval(order, originOf(request));
        send(response, 200, {
          ...orderView(order, await cardApprovalNeeded(order), cardStateFor(order)),
          ...(approval === null ? {} : { approval_url: approval.url, approval_expires_at: approval.expires_at }),
        });
        return;
      }

      if (method === 'POST' && action === '/transfer') {
        const body = await readBody(request);
        const order = await store.order(developer.id, id);
        if (!['awaiting_user', 'paid'].includes(order.status)) {
          throw new CommerceError('conflict', `a ${order.status} order cannot take a payment instruction`);
        }
        if (order.status === 'paid') {
          throw new CommerceError('conflict', 'this order is already paid; there is nothing to instruct');
        }
        if (order.payment) {
          if (expired(order.payment, at)) {
            throw new CommerceError('quote_expired', 'the transfer this order was given has expired; prepare a fresh order', {
              reference: order.payment.reference,
            });
          }
          send(response, 200, { ...orderView(order, await cardApprovalNeeded(order)), transfer: transferView(order.payment) });
          return;
        }

        const railId = typeof body.rail === 'string' ? body.rail : '';
        const adapter = options.registry.get(order.merchant);
        if (!(adapter.rails as readonly string[]).includes(railId)) {
          throw new CommerceError('merchant_unsupported', `${order.merchant} cannot be paid through ${railId || 'nothing'}`, {
            rails: adapter.rails,
          });
        }
        const rail = (options.rail ?? processorRail)(railId as 'paystack' | 'flutterwave');
        if (!rail) {
          throw new CommerceError('conflict', `${railId} instructions are read from the merchant's own page during a browser run, never created here`);
        }

        const customer = (body.customer ?? {}) as Record<string, unknown>;
        const email = typeof customer.email === 'string' ? customer.email.trim() : '';
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          throw new CommerceError('invalid_input', 'customer.email is required for a processor transfer');
        }
        const details = await rail.createTransfer({
          reference: order.id,
          amount: order.total,
          customer: {
            email,
            ...(typeof customer.name === 'string' && customer.name.trim() ? { name: customer.name.trim() } : {}),
            ...(typeof customer.phone === 'string' && customer.phone.trim() ? { phone: customer.phone.trim() } : {}),
          },
        });
        const stored = await store.recordPayment(developer.id, id, {
          rail: details.rail as StoredPayment['rail'],
          reference: details.reference,
          bank: details.bank,
          accountName: details.accountName,
          accountNumber: details.accountNumber,
          amount: details.amount,
          expiresAt: details.expiresAt,
          createdAt: at,
        });
        send(response, 201, { ...orderView(stored, await cardApprovalNeeded(stored)), transfer: transferView(stored.payment as StoredPayment) });
        return;
      }

      if (method === 'POST' && action === '/cancel') {
        const body = await readBody(request);
        const order = await store.order(developer.id, id);
        assertOrderOwner(order, body.user_ref, true);
        if (!['quoted', 'awaiting_user'].includes(order.status)) {
          throw new CommerceError('conflict', `a ${order.status} order cannot be cancelled`);
        }
        // A card approval already sent can still be answered, and answering it pays
        // the store. Cancelling would leave that link dangerous, so it is refused
        // until the approval is answered or allowed to expire.
        const openCard = vaultStateFor(order, originOf(request), at);
        if (openCard && (openCard.status === 'awaiting_approval' || openCard.status === 'starting')) {
          throw new CommerceError('conflict', 'a card approval is open on this order; answer it or let it expire before cancelling', {
            approval_url: openCard.approval_url,
            expires_at: openCard.expires_at,
          });
        }
        if (order.merchantOrderRef) {
          throw new CommerceError('conflict', 'this order is already placed at the store; cancel it with the store, not here');
        }
        const cancelled = await store.recordEvent(developer.id, id, { type: 'cancelled', actor: 'human' }, { now: at });
        notify(cancelled);
        send(response, 200, orderView(cancelled, await cardApprovalNeeded(cancelled)));
        return;
      }

    }

    throw new CommerceError('not_found', 'no such route');
  };

  return createHttpServer((request, response) => {
    route(request, response).catch(async (error: unknown) => {
      const failure = asCommerceError(error);
      if (!response.headersSent) {
        // A store that needs a sign-in names Konga's own login page. The person
        // signs in on Bailey's link, so the session is saved; Konga's page is
        // only what the browser opens after that.
        if (failure.code === 'approval_required' && failure.details.login_required === true) {
          const merchant = failure.details.merchant;
          // The hash on the error is not the caller. A merchant that names
          // another person's hash must not have their live bearer returned.
          delete failure.details.user_ref_hash;
          const bound = callerHash.get(request);
          const developer = await authenticate(request).catch(() => null);
          if (developer && (merchant === 'konga' || merchant === 'jumia') && typeof bound === 'string' && bound.startsWith('u_')) {
            const city = typeof failure.details.city === 'string' && failure.details.city.trim() !== '' ? failure.details.city.trim().slice(0, 80) : 'Lagos';
            const device = failure.details.device === 'mobile' ? 'mobile' : 'desktop';
            const at = now();
            const entry = storeSignin.findLive(merchant, bound, at) ?? storeSignin.create({
              merchant,
              token: randomBytes(16).toString('hex'),
              userRefHash: bound,
              city,
              device,
              at,
            });
            const url = `${options.reviewBaseUrl.replace(/\/$/, '')}/signin/${merchant}/${entry.token}`;
            failure.details.login_url = url;
            failure.details.reconnect_url = url;
            const signin = failure.details.signin;
            if (signin !== null && typeof signin === 'object') (signin as { open: string }).open = url;
          }
        }
        send(response, failure.status, failure.toJSON());
      } else response.destroy();
    });
  });
}

export type { Caps, MerchantContext, OrderMode, QuoteTerms, Store, WebhookSender };
