/**
 * Crossmint Agent Cards: the card rail, without us ever holding the card.
 *
 * A person saves a card in Crossmint's vault once. To pay a merchant's checkout
 * we create an order intent — a spending limit on that card for one merchant,
 * expiring in minutes — and the person approves it with Crossmint's own
 * verification (a passkey on their device). Each payment then mints a one-time
 * credential for the exact amount: a card-network token when the card supports
 * one, or the saved card encrypted to our RSA key when it does not. The card
 * number is decrypted only where the payment is typed, never stored or logged.
 *
 * The client key and the user's JWT are both required: the key names the
 * project, the JWT names whose card and whose allowance are in play.
 */
import { compactDecrypt } from 'jose';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { CardConsent } from '../core/consent.ts';
import { verifyCardConsent } from '../core/consent.ts';
import { CommerceError } from '../core/errors.ts';
import { compareMoney, isCurrency, moneyFromUnits, type Money } from '../core/money.ts';
import { normalizeKey } from './privysolana.ts';
import type { CardVault, CardVaultPurchase, MerchantCheck, PlaceholderCard } from './vault.ts';

export const CROSSMINT_API_BASE = 'https://www.crossmint.com/api/unstable';

export interface CrossmintMerchant {
  readonly name: string;
  readonly url: string;
  readonly countryCode: string;
}

export interface CrossmintOrderIntentRail {
  /** `agentic-token` (Visa Intelligent Commerce / Mastercard Agent Pay), `encrypted-card`, or `spt`. */
  readonly rail: string;
  /** `vic` or `agentpay` on a card-network rail; absent on `encrypted-card`. */
  readonly provider?: string;
  /** `active`, `pending_verification`, `pending_cvc_recollection`, `error`. */
  readonly status: string;
  readonly credentialFormats?: readonly string[];
  readonly error?: { readonly code?: string; readonly message?: string } | null;
}

export interface CrossmintOrderIntent {
  readonly orderIntentId: string;
  readonly paymentMethodId?: string;
  /** `active` while the allowance exists; `cancelled` or `expired` once it does not. */
  readonly status: string;
  readonly amount: {
    readonly total: string;
    readonly spent: string;
    readonly reserved: string;
    readonly available: string;
    readonly currency: string;
  };
  readonly merchant?: CrossmintMerchant;
  readonly description?: string;
  readonly rails: readonly CrossmintOrderIntentRail[];
  readonly verificationConfig?: Record<string, unknown>;
  readonly expiresAt?: string;
}

export interface CrossmintCardCredential {
  readonly number: string;
  readonly expirationMonth: number | string;
  readonly expirationYear: number | string;
  readonly cvc: string;
}

export interface CrossmintMintedCredential {
  readonly id: string;
  readonly rail: string;
  readonly provider?: string;
  readonly amount?: { readonly value: string; readonly currency: string };
  readonly credential: { readonly format: 'card'; readonly value: CrossmintCardCredential | string };
  readonly expiresAt?: string;
}

export interface CrossmintOrderIntentInput {
  readonly paymentMethodId: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly merchant?: CrossmintMerchant;
  readonly description?: string;
  readonly expiresAt?: string;
}

export interface CrossmintMintInput {
  readonly rail: string;
  readonly provider?: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly merchant?: CrossmintMerchant;
  readonly publicKey?: { readonly kty: string; readonly n: string; readonly e: string };
}

/** A card saved in the vault, as the payments API lists it. */
export interface CrossmintSavedCard {
  readonly paymentMethodId: string;
  readonly brand: string | null;
  readonly last4: string | null;
  readonly expMonth: number | null;
  readonly expYear: number | null;
}

export interface CrossmintOrderIntentsOptions {
  /** The client-side key the order-intents API asks for, with the origin it is allowed on. */
  readonly clientKey: string;
  /** The origin Crossmint allows this client key on, sent as the Origin header. */
  readonly origin?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CommerceError('invalid_input', `${field} is required`);
  return value.trim();
}

function decimalMoney(money: Money): { value: string; currency: string } {
  return { value: (money.units / 100).toFixed(2), currency: money.currency };
}

function crossmintErrorCode(status: number, code: string | undefined): 'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'rate_limited' | 'invalid_input' | 'approval_required' | 'merchant_unsupported' | 'spend_cap' | 'store_unavailable' {
  if (code === 'ORDER_INTENT_CVC_RECOLLECTION_REQUIRED') return 'approval_required';
  if (code === 'project:addon.required') return 'merchant_unsupported';
  if (code === 'ORDER_INTENT_INVALID_PUBLIC_KEY') return 'invalid_input';
  if (code === 'ORDER_INTENT_CREDENTIAL_UNAVAILABLE') return 'spend_cap';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 422) return 'invalid_input';
  return 'store_unavailable';
}

export class CrossmintOrderIntentsClient {
  readonly #clientKey: string;
  readonly #origin: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: CrossmintOrderIntentsOptions) {
    this.#clientKey = requireText(options.clientKey, 'a Crossmint client key');
    this.#origin = String(options.origin ?? '').trim().replace(/\/+$/, '');
    this.#baseUrl = (options.baseUrl ?? CROSSMINT_API_BASE).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  async createOrderIntent(jwt: string, input: CrossmintOrderIntentInput): Promise<CrossmintOrderIntent> {
    const paymentMethodId = requireText(input.paymentMethodId, 'a saved card id');
    const amount = requireText(input.amount?.value, 'an amount');
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
      throw new CommerceError('invalid_input', 'an order intent amount must be a positive decimal');
    }
    const currency = requireText(input.amount?.currency, 'a currency').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new CommerceError('invalid_input', 'a currency must be a three-letter ISO code');
    const body: Record<string, unknown> = {
      paymentMethodId,
      amount: { value: amount, currency },
      ...(input.merchant ? { merchant: input.merchant } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    };
    const answer = await this.#call<CrossmintOrderIntent>(jwt, 'POST', '/order-intents', body);
    return this.#intent(answer);
  }

  async getOrderIntent(jwt: string, orderIntentId: string): Promise<CrossmintOrderIntent> {
    const id = requireText(orderIntentId, 'an order intent id');
    return this.#intent(await this.#call<CrossmintOrderIntent>(jwt, 'GET', `/order-intents/${encodeURIComponent(id)}`));
  }

  async listOrderIntents(jwt: string): Promise<CrossmintOrderIntent[]> {
    const answer = await this.#call<unknown>(jwt, 'GET', '/order-intents');
    const list = Array.isArray(answer)
      ? answer
      : Array.isArray((answer as { orderIntents?: unknown })?.orderIntents)
        ? (answer as { orderIntents: unknown[] }).orderIntents
        : Array.isArray((answer as { data?: unknown })?.data)
          ? (answer as { data: unknown[] }).data
          : [];
    return list.map((entry) => this.#intent(entry as CrossmintOrderIntent));
  }

  /** Mint one credential for the exact amount. The card material is returned once and never stored. */
  async mintCredential(jwt: string, orderIntentId: string, input: CrossmintMintInput): Promise<CrossmintMintedCredential> {
    const id = requireText(orderIntentId, 'an order intent id');
    const rail = requireText(input.rail, 'a rail');
    const amount = requireText(input.amount?.value, 'an amount');
    const currency = requireText(input.amount?.currency, 'a currency').toUpperCase();
    const body: Record<string, unknown> = {
      rail,
      amount: { value: amount, currency },
      credential:
        rail === 'encrypted-card'
          ? { format: 'card', ...(input.publicKey ? { publicKey: input.publicKey } : {}) }
          : { format: 'card' },
    };
    if (input.provider) body.provider = input.provider;
    if (input.merchant) body.merchant = input.merchant;
    const answer = await this.#call<CrossmintMintedCredential>(
      jwt,
      'POST',
      `/order-intents/${encodeURIComponent(id)}/credentials`,
      body,
    );
    if (!answer || typeof answer !== 'object' || typeof answer.id !== 'string') {
      throw new CommerceError('merchant_unsupported', 'Crossmint did not return a credential', { vault: 'crossmint' });
    }
    return answer;
  }

  #intent(answer: CrossmintOrderIntent): CrossmintOrderIntent {
    if (!answer || typeof answer !== 'object' || typeof answer.orderIntentId !== 'string' || typeof answer.status !== 'string') {
      throw new CommerceError('store_unavailable', 'Crossmint sent an order intent with no id or status');
    }
    return { ...answer, rails: Array.isArray(answer.rails) ? answer.rails : [] };
  }

  /** The payments API base: the card save flow and the saved-card list live there. */
  #paymentsBase(): string {
    const root = this.#clientKey.startsWith('ck_staging_') ? 'https://staging.crossmint.com' : 'https://www.crossmint.com';
    return this.#baseUrl === CROSSMINT_API_BASE ? `${root}/api/2026-09-16` : this.#baseUrl.replace(/\/api\/unstable\/?$/, '/api/2026-09-16');
  }

  async #paymentFetch(token: string, method: 'GET' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      return await this.#fetch(url, {
        method,
        headers: {
          'X-API-KEY': this.#clientKey,
          ...(this.#origin !== '' ? { Origin: this.#origin } : {}),
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw new CommerceError('store_unavailable', 'Crossmint did not answer in time');
      throw new CommerceError('store_unavailable', 'Crossmint could not be reached');
    } finally {
      clearTimeout(timer);
    }
  }

  async #paymentFailure(response: Response): Promise<CommerceError> {
    const raw = await response.text().catch(() => '');
    let detail: { message?: unknown; code?: unknown } | null = null;
    try {
      detail = raw.trim() === '' ? null : (JSON.parse(raw) as { message?: unknown; code?: unknown });
    } catch {
      detail = null;
    }
    const code = typeof detail?.code === 'string' ? detail.code : undefined;
    const message = typeof detail?.message === 'string' && detail.message.trim() !== '' ? detail.message.trim() : `Crossmint answered ${response.status}`;
    return new CommerceError(crossmintErrorCode(response.status, code), message, {
      vault: 'crossmint',
      status: response.status,
      ...(code ? { crossmintCode: code } : {}),
    });
  }

  /**
   * Register a saved card for Order Intents with the buyer's email and country.
   *
   * The PUT runs as the card's owner: the user JWT is the only credential that
   * names whose card this is, so Crossmint refuses a card that belongs to
   * someone else rather than letting one person register another's.
   */
  async registerPaymentMethod(
    jwt: string,
    paymentMethodId: string,
    input: { readonly email: string; readonly countryCode: string; readonly languageCode?: string },
  ): Promise<void> {
    const token = requireText(jwt, 'a user JWT');
    const id = requireText(paymentMethodId, 'a saved card id');
    const email = requireText(input.email, 'an email for the card');
    const countryCode = requireText(input.countryCode, 'a country code for the card').toUpperCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CommerceError('invalid_input', 'the email for the card is not an email address');
    if (!/^[A-Z]{2}$/.test(countryCode)) throw new CommerceError('invalid_input', 'the country for the card must be a two-letter code');
    const response = await this.#paymentFetch(token, 'PUT', `${this.#paymentsBase()}/payment-methods/${encodeURIComponent(id)}/order-intent-registration`, {
      email,
      countryCode,
      languageCode: input.languageCode ?? 'en-US',
    });
    if (!response.ok) throw await this.#paymentFailure(response);
  }

  /** Every card saved in the vault for this person, newest first. */
  async listPaymentMethods(jwt: string): Promise<CrossmintSavedCard[]> {
    const token = requireText(jwt, 'a user JWT');
    const response = await this.#paymentFetch(token, 'GET', `${this.#paymentsBase()}/payment-methods`);
    if (!response.ok) throw await this.#paymentFailure(response);
    const answer = (await response.json().catch(() => null)) as { data?: unknown } | null;
    const rows = Array.isArray(answer?.data) ? answer.data : [];
    return rows.flatMap((row): CrossmintSavedCard[] => {
      if (!row || typeof row !== 'object') return [];
      const item = row as {
        paymentMethodId?: unknown;
        type?: unknown;
        status?: unknown;
        card?: { brand?: unknown; last4?: unknown; expiration?: { month?: unknown; year?: unknown } };
      };
      if (typeof item.paymentMethodId !== 'string' || item.paymentMethodId === '') return [];
      if (item.type !== undefined && item.type !== 'card') return [];
      if (item.status !== undefined && item.status !== 'active') return [];
      const month = Number(item.card?.expiration?.month);
      const year = Number(item.card?.expiration?.year);
      return [{
        paymentMethodId: item.paymentMethodId,
        brand: typeof item.card?.brand === 'string' ? item.card.brand : null,
        last4: typeof item.card?.last4 === 'string' ? item.card.last4 : null,
        expMonth: Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
        expYear: Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null,
      }];
    });
  }

  /** Delete a saved card from the vault as its owner; one already gone counts as deleted. */
  async deletePaymentMethod(jwt: string, paymentMethodId: string): Promise<void> {
    const token = requireText(jwt, 'a user JWT');
    const id = requireText(paymentMethodId, 'a saved card id');
    const response = await this.#paymentFetch(token, 'DELETE', `${this.#paymentsBase()}/payment-methods/${encodeURIComponent(id)}`);
    if (response.ok || response.status === 404) return;
    throw await this.#paymentFailure(response);
  }

  async #call<T>(jwt: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = requireText(jwt, 'a user JWT');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          'X-API-KEY': this.#clientKey,
          // The order-intents API takes a client-side key only from an origin the
          // Crossmint console allows, so the deployment's own origin travels here.
          ...(this.#origin !== '' ? { Origin: this.#origin } : {}),
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new CommerceError(method === 'GET' ? 'store_unavailable' : 'outcome_unknown', 'Crossmint did not answer in time');
      }
      throw new CommerceError('store_unavailable', 'Crossmint could not be reached');
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const detail = parsed as { message?: unknown; code?: unknown } | null;
      const code = typeof detail?.code === 'string' ? detail.code : undefined;
      const message =
        typeof detail?.message === 'string' && detail.message.trim() !== ''
          ? detail.message.trim()
          : `Crossmint answered ${response.status}`;
      throw new CommerceError(crossmintErrorCode(response.status, code), message, {
        vault: 'crossmint',
        status: response.status,
        ...(code ? { crossmintCode: code } : {}),
      });
    }
    if (parsed === null) {
      if (text.trim() === '') return {} as T;
      throw new CommerceError('store_unavailable', 'Crossmint sent an answer that is not JSON');
    }
    return parsed as T;
  }
}

/**
 * The rail a card credential should be minted from: a card-network token when
 * one is active (the network enforces the limit and the real card never leaves
 * the vault), otherwise the encrypted-card fallback.
 */
export function pickCardRail(intent: CrossmintOrderIntent): CrossmintOrderIntentRail | null {
  const rails = Array.isArray(intent.rails) ? intent.rails : [];
  const network = rails.find(
    (rail) => rail.rail === 'agentic-token' && rail.status === 'active' && (rail.credentialFormats ?? []).includes('card'),
  );
  if (network) return network;
  return rails.find((rail) => rail.rail === 'encrypted-card' && rail.status === 'active') ?? null;
}

/** A card-network rail waiting for the person's verification, when no rail is active yet. */
export function pendingCardRail(intent: CrossmintOrderIntent): CrossmintOrderIntentRail | null {
  const rails = Array.isArray(intent.rails) ? intent.rails : [];
  return (
    rails.find(
      (rail) =>
        rail.status === 'pending_verification' &&
        (rail.rail === 'agentic-token' || rail.rail === 'spt') &&
        (rail.credentialFormats ?? ['card']).includes('card'),
    ) ?? null
  );
}

/**
 * When the encrypted-card fallback may stand in for a card-network rail that is
 * still waiting on the network's own verification.
 */
export interface CardRailChoice {
  /**
   * The person already approved this exact order and total with their passkey.
   * The network rail's verification would be a second approval of the same
   * charge, so the saved card's encrypted rail may carry it instead.
   */
  readonly passkeyApproved?: boolean;
  /** Whether this deployment holds the key that decrypts an encrypted card. */
  readonly encryptedCard?: boolean;
}

/**
 * The rail a charge may use right now. The encrypted-card fallback is only used
 * when no card-network rail is waiting on the person's verification — that rail
 * charges without asking, which would skip the passkey approval the network rail
 * exists to require — unless the person already gave that approval over this
 * exact order with their passkey.
 */
function usableCardRail(intent: CrossmintOrderIntent, choice: CardRailChoice = {}): { rail: CrossmintOrderIntentRail | null; pending: boolean } {
  const active = pickCardRail(intent);
  const pending = pendingCardRail(intent);
  if (active !== null && active.rail !== 'encrypted-card') return { rail: active, pending: pending !== null };
  if (pending !== null) {
    if (choice.passkeyApproved === true && choice.encryptedCard === true && active !== null) return { rail: active, pending: true };
    return { rail: null, pending: true };
  }
  return { rail: active, pending: false };
}

/** True when the intent has a card rail that can charge without waiting on the person. */
export function cardRailReady(intent: CrossmintOrderIntent, choice: CardRailChoice = {}): boolean {
  return usableCardRail(intent, choice).rail !== null;
}

/**
 * What an order intent says the card has spent and is holding, in the money's
 * own units. Amounts are read defensively — a number, a decimal string, or an
 * object carrying `value` — and an unreadable amount is `null`, never zero: a
 * charge whose size cannot be read is not "nothing charged".
 */
export function intentCharge(intent: CrossmintOrderIntent | null): { spent: number; reserved: number } | null {
  if (intent === null || intent === undefined) return null;
  const amount = (intent.amount ?? null) as unknown;
  if (amount === null || typeof amount !== 'object') return null;
  const read = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (value !== null && typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
      return read((value as { value: unknown }).value);
    }
    return null;
  };
  const spent = read((amount as Record<string, unknown>).spent);
  const reserved = read((amount as Record<string, unknown>).reserved);
  if (spent === null || reserved === null) return null;
  return { spent, reserved };
}

/**
 * Whether an intent's own amounts say this order was paid in full: the charge
 * is in the order's currency and at least its total. Any other positive spent
 * amount — another currency, a partial charge — is not this order paid.
 */
export function intentPaidInFull(intent: CrossmintOrderIntent | null, expected: Money): boolean {
  const charge = intentCharge(intent);
  if (intent === null || charge === null || charge.spent <= 0) return false;
  const currency = typeof intent.amount?.currency === 'string' ? intent.amount.currency.toUpperCase() : '';
  if (currency !== expected.currency.toUpperCase()) return false;
  return Math.round(charge.spent * 100) >= expected.units;
}

/**
 * How much more than this order's total the intent says the card spent, in the
 * total's own minor units, when the charge is in the order's currency and above
 * its total. `null` when the charge is another currency, partial, or exact: an
 * overcharge is still this order paid, but the excess is the person's to know.
 */
/** The total an intent was minted for, in the money's own units, when readable. */
export function intentTotal(intent: CrossmintOrderIntent | null): Money | null {
  if (intent === null || intent === undefined) return null;
  const amount = intent.amount as unknown as Record<string, unknown> | undefined;
  if (!amount || typeof amount.total !== 'string' && typeof amount.total !== 'number') return null;
  const units = Math.round(Number(amount.total) * 100);
  if (!Number.isFinite(units) || units <= 0) return null;
  const currency = typeof amount.currency === 'string' ? amount.currency.toUpperCase() : '';
  if (!isCurrency(currency)) return null;
  return moneyFromUnits(units, currency);
}

export function intentChargeExcess(intent: CrossmintOrderIntent | null, expected: Money): number | null {
  const charge = intentCharge(intent);
  if (intent === null || charge === null || charge.spent <= 0) return null;
  const currency = typeof intent.amount?.currency === 'string' ? intent.amount.currency.toUpperCase() : '';
  if (currency !== expected.currency.toUpperCase()) return null;
  const excess = Math.round(charge.spent * 100) - expected.units;
  return excess > 0 ? excess : null;
}

/**
 * Whether an order intent could still charge: it has not been cancelled or
 * expired, and the expiry it states has not passed. An intent that is neither
 * is live, whatever else its status says.
 */
export function intentLive(intent: CrossmintOrderIntent | null, at: number): boolean {
  if (intent === null || intent === undefined) return false;
  if (intent.status === 'expired' || intent.status === 'cancelled') return false;
  if (typeof intent.expiresAt === 'string' && intent.expiresAt.trim() !== '') {
    const expiresAt = Date.parse(intent.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= at) return false;
  }
  return true;
}

/** The public JWK Crossmint encrypts to, derived from the private key that decrypts. */
export function crossmintEncryptionPublicKey(privateKey: string): { kty: string; n: string; e: string } {
  const key = createPublicKey(createPrivateKey(normalizeKey(privateKey)));
  const jwk = key.export({ format: 'jwk' }) as { kty?: string; n?: string; e?: string };
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    throw new CommerceError('invalid_input', 'the encrypted-card key must be an RSA key');
  }
  return { kty: 'RSA', n: jwk.n, e: jwk.e };
}

/** Decrypt the JWE Crossmint minted to our public key (RSA-OAEP-256 + A256GCM). */
export async function decryptCrossmintCard(jwe: string, privateKey: string): Promise<CrossmintCardCredential> {
  const key = createPrivateKey(normalizeKey(privateKey));
  let plaintext: Uint8Array;
  try {
    ({ plaintext } = await compactDecrypt(jwe, key));
  } catch {
    throw new CommerceError('merchant_unsupported', 'the encrypted card could not be decrypted with this key', { vault: 'crossmint' });
  }
  let parsed: Partial<CrossmintCardCredential>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext)) as Partial<CrossmintCardCredential>;
  } catch {
    throw new CommerceError('merchant_unsupported', 'the decrypted card is not JSON', { vault: 'crossmint' });
  }
  return {
    number: String(parsed.number ?? ''),
    expirationMonth: parsed.expirationMonth ?? '',
    expirationYear: parsed.expirationYear ?? '',
    cvc: String(parsed.cvc ?? ''),
  };
}

function placeholderFromCard(card: CrossmintCardCredential, injectionRef: string): PlaceholderCard {
  const number = String(card.number ?? '').replace(/\s+/g, '');
  if (!/^\d{12,19}$/.test(number)) {
    throw new CommerceError('merchant_unsupported', 'Crossmint did not return a usable card number', { vault: 'crossmint' });
  }
  const month = String(card.expirationMonth ?? '').trim().padStart(2, '0');
  const rawYear = String(card.expirationYear ?? '').trim();
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  return { number, expMonth: month, expYear: year, cvc: String(card.cvc ?? ''), injectionRef };
}

export interface CrossmintVaultOptions {
  /** The client-side key the browser SDK needs and the order-intents API is called with. */
  readonly clientKey: string;
  /** The origin Crossmint allows that client key on, sent as the Origin header. */
  readonly origin?: string;
  /** The user's Crossmint JWT, minted by us for the user-ref hash. */
  readonly jwtFor: (userRefHash: string) => Promise<string> | string;
  /** The user's saved card id in Crossmint (the payment method id Crossmint returned). */
  readonly paymentMethodFor: (userRefHash: string) => Promise<string | null> | string | null;
  /** The RSA private key for the encrypted-card rail; its public half goes to Crossmint. */
  readonly privateKey?: string;
  readonly publicKey?: { readonly kty: string; readonly n: string; readonly e: string };
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly intentTtlMs?: number;
  readonly client?: CrossmintOrderIntentsClient;
  /** The secret that signs a card consent: a consent this vault cannot verify is no consent. */
  readonly consentSecret?: string;
  /** Spent consent nonces, so a restart or another instance cannot spend the same token again. */
  readonly spentConsents?: {
    load: () => Promise<ReadonlyArray<{ nonce: string; until: number; intentId: string }>>;
    save: (nonce: string, until: number, intentId: string) => Promise<void>;
    /** Insert the spend if absent. `ok` is false when another instance already spent it on a different intent. */
    claim?: (nonce: string, until: number, intentId: string) => Promise<{ ok: boolean }>;
  };
}

export class CrossmintVault implements CardVault {
  readonly id = 'crossmint' as const;
  readonly enabled = true;
  readonly #clientKey: string;
  readonly #client: CrossmintOrderIntentsClient;
  readonly #jwtFor: (userRefHash: string) => Promise<string> | string;
  readonly #paymentMethodFor: (userRefHash: string) => Promise<string | null> | string | null;
  readonly #privateKey: string | null;
  readonly #publicKey: { readonly kty: string; readonly n: string; readonly e: string } | null;
  readonly #now: () => number;
  readonly #intentTtlMs: number;
  readonly #consentSecret: string | undefined;
  readonly #loadSpent: (() => Promise<ReadonlyArray<{ nonce: string; until: number; intentId: string }>>) | undefined;
  readonly #saveSpent: ((nonce: string, until: number, intentId: string) => Promise<void>) | undefined;
  readonly #claimSpent: ((nonce: string, until: number, intentId: string) => Promise<{ ok: boolean }>) | undefined;
  /** The load currently in flight, so a second caller waits instead of accepting a consent the first has not read yet. */
  #spentLoad: Promise<void> | null = null;
  /** Which user an order intent belongs to, so minting and status can sign as them. */
  readonly #owners = new Map<string, string>();
  /** The order intent one purchase already created, so a retry resumes it instead of minting a second allowance. */
  readonly #intents = new Map<string, string>();
  /** Intents an order passkey approval let charge from the encrypted-card rail, until that consent expires. */
  readonly #approvedFallback = new Map<string, number>();
  /** Consent nonces already spent, and the intent each was spent on, until they expire. */
  readonly #spentNonces = new Map<string, { readonly until: number; readonly intentId: string }>();
  /** The order, terms and person each intent was prepared for, so a consent must match them. */
  readonly #bindings = new Map<string, { readonly orderId: string; readonly termsHash: string; readonly userRefHash: string }>();
  /** The total each intent was minted for, so a charge is only "paid" when it covers it. */
  readonly #expected = new Map<string, Money>();

  constructor(options: CrossmintVaultOptions) {
    this.#clientKey = options.clientKey;
    this.#client = options.client ?? new CrossmintOrderIntentsClient({
      clientKey: options.clientKey,
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.#jwtFor = options.jwtFor;
    this.#paymentMethodFor = options.paymentMethodFor;
    this.#privateKey = options.privateKey ? normalizeKey(options.privateKey) : null;
    this.#publicKey = options.publicKey ?? (this.#privateKey ? crossmintEncryptionPublicKey(this.#privateKey) : null);
    this.#now = options.now ?? Date.now;
    this.#intentTtlMs = options.intentTtlMs ?? 15 * 60 * 1000;
    this.#consentSecret = options.consentSecret;
    this.#loadSpent = options.spentConsents?.load;
    this.#saveSpent = options.spentConsents?.save;
    this.#claimSpent = options.spentConsents?.claim;
  }

  /**
   * Refresh spends recorded by any instance before this one accepts a consent.
   * A load in flight is shared, so a second caller cannot accept a token the
   * first is still reading. A later call reads again: another instance may have
   * spent a nonce since the last refresh.
   */
  async hydrateSpentNonces(): Promise<void> {
    if (this.#loadSpent === undefined) return;
    while (this.#spentLoad) await this.#spentLoad;
    const load = this.#loadSpent;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#spentLoad = gate;
    try {
      const rows = await load();
      for (const row of rows) this.#spentNonces.set(row.nonce, { until: row.until, intentId: row.intentId });
    } finally {
      this.#spentLoad = null;
      release();
    }
  }

  /**
   * Whether this token is a genuine, unspent consent for this exact order, its
   * current terms, this person and this total.
   */
  #consentVerdict(
    consent: CardConsent | undefined,
    expected: { readonly total: Money; readonly orderId: string; readonly termsHash: string; readonly userRefHash: string },
  ): { ok: boolean; expiresAt: number } {
    if (consent === undefined) return { ok: false, expiresAt: 0 };
    const spent = this.#spentNonces.get(consent.nonce);
    if (spent !== undefined) {
      if (spent.until > this.#now()) return { ok: false, expiresAt: 0 };
      this.#spentNonces.delete(consent.nonce);
    }
    const verdict = verifyCardConsent({
      secret: this.#consentSecret,
      consent,
      expected: {
        total: expected.total,
        orderId: expected.orderId,
        termsHash: expected.termsHash,
        userRefHash: expected.userRefHash,
        now: this.#now(),
      },
    });
    if (!verdict.ok) return { ok: false, expiresAt: 0 };
    return { ok: true, expiresAt: verdict.consent.expires_at };
  }

  /** What a purchase must name for a consent to be bound to it; null when it names nothing. */
  #purchaseBinding(purchase: CardVaultPurchase, userRefHash: string): { orderId: string; termsHash: string; userRefHash: string } | null {
    if (typeof purchase.orderId !== 'string' || purchase.orderId === '') return null;
    if (typeof purchase.termsHash !== 'string' || purchase.termsHash === '') return null;
    return { orderId: purchase.orderId, termsHash: purchase.termsHash, userRefHash };
  }

  /**
   * Spend a consent once: the same token never skips verification for a second
   * allowance, whichever path accepted it. The intent it was spent on is kept so
   * the same request re-presenting it for that same intent stays idempotent.
   */
  #spendConsent(consent: CardConsent, intentId: string): void {
    this.#spentNonces.set(consent.nonce, { until: consent.expires_at, intentId });
    if (this.#spentNonces.size > 1000) {
      const at = this.#now();
      for (const [nonce, spent] of this.#spentNonces) if (spent.until <= at) this.#spentNonces.delete(nonce);
    }
  }

  /** Whether this token was already spent on this exact intent and still stands. */
  #spentOn(consent: CardConsent | undefined, intentId: string): number | null {
    if (consent === undefined) return null;
    const spent = this.#spentNonces.get(consent.nonce);
    if (spent === undefined || spent.intentId !== intentId || spent.until <= this.#now()) return null;
    return spent.until;
  }

  #rememberBinding(orderIntentId: string, binding: { orderId: string; termsHash: string; userRefHash: string }): void {
    this.#bindings.set(orderIntentId, binding);
    if (this.#bindings.size > 500) {
      const oldest = this.#bindings.keys().next().value;
      if (oldest !== undefined) this.#bindings.delete(oldest);
    }
  }

  /** The client-side key the browser SDK needs; it is public by design. */
  get clientKey(): string {
    return this.#clientKey;
  }

  /** A short-lived user token for the browser SDK, minted for the user-ref hash. */
  async userToken(userRefHash: string): Promise<string> {
    return this.#jwtFor(userRefHash);
  }

  /** Read an order intent as its owner, for the passkey verification page. */
  async readIntent(userRefHash: string, orderIntentId: string): Promise<CrossmintOrderIntent> {
    const jwt = await this.#jwtFor(userRefHash);
    return this.#client.getOrderIntent(jwt, orderIntentId);
  }

  async merchantCheck(domain: string): Promise<MerchantCheck> {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new CommerceError('invalid_input', 'a merchant domain is required');
    return 'supported';
  }

  async prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string) {
    if (compareMoney(purchase.total, maxSpend) > 0) {
      throw new CommerceError('spend_cap', 'the purchase total is above the approved ceiling');
    }
    await this.hydrateSpentNonces();
    const userRefHash = purchase.userRefHash;
    if (!userRefHash) {
      throw new CommerceError('invalid_input', 'the Crossmint vault needs the user the saved card belongs to');
    }
    const jwt = await this.#jwtFor(userRefHash);
    const binding = this.#purchaseBinding(purchase, userRefHash);
    // A retry of the same purchase resumes the allowance it already created: the
    // person may have verified that one, and a second intent would ask again.
    const remembered = idempotencyKey ? this.#intents.get(idempotencyKey) : undefined;
    if (remembered) {
      // A read that failed is not a dead allowance: nothing is minted over it. A
      // 404 is the one answer that says the allowance does not exist at all.
      let existing: CrossmintOrderIntent | null;
      try {
        existing = await this.#client.getOrderIntent(jwt, remembered);
      } catch (error) {
        if (error instanceof CommerceError && error.code === 'not_found') {
          existing = null;
        } else {
          throw new CommerceError('store_unavailable', 'the card allowance for this order could not be read, so nothing new was minted; read the order and try again', {
            order_intent_id: remembered,
          });
        }
      }
      const wanted = decimalMoney(purchase.total);
      const charge = intentCharge(existing);
      // A charge on this allowance is never replaced by a second allowance: the
      // person may already have been charged, and a fresh intent would be a
      // second charge on the same order.
      if (existing && charge !== null && charge.spent > 0) {
        throw new CommerceError(
          'conflict',
          'this order already has a charge on its card allowance; read the order before charging again',
          { order_intent_id: existing.orderIntentId, spent: charge.spent, currency: existing.amount?.currency ?? null },
        );
      }
      // Money held on the allowance is a charge in flight: a repriced checkout
      // must not mint a second allowance beside it, and the same total is not
      // reused over a payment that may already be landing.
      if (existing && charge !== null && charge.reserved > 0) {
        throw new CommerceError(
          'conflict',
          'this order has a card payment in flight on its allowance; read the order before charging again',
          { order_intent_id: existing.orderIntentId, reserved: charge.reserved, currency: existing.amount?.currency ?? null },
        );
      }
      // The remembered intent stands only for the exact amount it was minted for.
      if (
        existing
        && existing.status === 'active'
        && typeof existing.amount?.total === 'string'
        && (existing.amount.currency ?? '').toUpperCase() === wanted.currency
        && Number(existing.amount.total) === Number(wanted.value)
      ) {
        this.#remember(existing.orderIntentId, userRefHash);
        if (binding !== null) this.#rememberBinding(existing.orderIntentId, binding);
        return this.#ready(this.#prepared(existing, purchase.cardConsent, purchase.total, purchase.checkout === true), purchase.cardConsent);
      }
      // A live allowance at another total was never charged and never submitted
      // (a submitted payment is never prepared again): the store repriced, so a
      // fresh allowance is minted for the new total and waits on the person's own
      // approval there. The old allowance is not carried under the old consent.
      this.#intents.delete(idempotencyKey);
    }
    const paymentMethodId = await this.#paymentMethodFor(userRefHash);
    if (!paymentMethodId) {
      throw new CommerceError('approval_required', 'no card is saved in the Crossmint vault for this person yet', {
        vault: 'crossmint',
        next_action: 'save_card',
      });
    }
    const intent = await this.#client.createOrderIntent(jwt, {
      paymentMethodId,
      amount: decimalMoney(purchase.total),
      merchant: {
        name: purchase.merchantName,
        url: `https://${purchase.domain}`,
        countryCode: purchase.countryCode,
      },
      description: purchase.merchantName,
      expiresAt: new Date(this.#now() + this.#intentTtlMs).toISOString(),
    });
    this.#remember(intent.orderIntentId, userRefHash);
    if (binding !== null) this.#rememberBinding(intent.orderIntentId, binding);
    if (idempotencyKey) {
      this.#intents.set(idempotencyKey, intent.orderIntentId);
      if (this.#intents.size > 500) {
        const oldest = this.#intents.keys().next().value;
        if (oldest !== undefined) this.#intents.delete(oldest);
      }
    }
    return this.#ready(this.#prepared(intent, purchase.cardConsent, purchase.total, purchase.checkout === true), purchase.cardConsent);
  }

  /** A ready allowance is not reported until its consent spend is claimed, so another instance cannot replay it. */
  async #ready(
    prepared: { transactionId: string; nextAction: string; reason?: string; rail?: string },
    consent?: CardConsent,
  ): Promise<{ transactionId: string; nextAction: string; reason?: string; rail?: string }> {
    if (prepared.nextAction !== 'payment_ready' || consent === undefined) return prepared;
    await this.hydrateSpentNonces();
    const spent = this.#spentNonces.get(consent.nonce);
    if (spent !== undefined && spent.intentId !== prepared.transactionId && spent.until > this.#now()) {
      return { ...prepared, nextAction: 'verification_required', reason: 'this consent was already spent' };
    }
    const until = spent?.until ?? consent.expires_at;
    const intentId = spent?.intentId ?? prepared.transactionId;
    if (this.#claimSpent !== undefined) {
      const claimed = await this.#claimSpent(consent.nonce, until, intentId);
      if (!claimed.ok) {
        this.#spentNonces.set(consent.nonce, { until, intentId: `other:${intentId}` });
        return { ...prepared, nextAction: 'verification_required', reason: 'this consent was already spent' };
      }
      this.#spentNonces.set(consent.nonce, { until, intentId });
      return prepared;
    }
    if (this.#saveSpent !== undefined && spent !== undefined) await this.#saveSpent(consent.nonce, spent.until, spent.intentId);
    return prepared;
  }

  /**
   * Re-adopt an order intent an earlier process created for this order, so a
   * restart resumes the same allowance instead of minting a second one.
   */
  adoptIntent(input: {
    readonly userRefHash: string;
    readonly orderIntentId: string;
    readonly expected: Money;
    readonly orderId?: string;
    readonly termsHash?: string;
    readonly cardConsent?: CardConsent;
    readonly idempotencyKey?: string;
  }): void {
    this.#remember(input.orderIntentId, input.userRefHash);
    this.#rememberExpected(input.orderIntentId, input.expected);
    const binding = typeof input.orderId === 'string' && input.orderId !== '' && typeof input.termsHash === 'string' && input.termsHash !== ''
      ? { orderId: input.orderId, termsHash: input.termsHash, userRefHash: input.userRefHash }
      : null;
    if (binding !== null) this.#rememberBinding(input.orderIntentId, binding);
    else this.#bindings.delete(input.orderIntentId);
    const verdict = binding === null ? { ok: false, expiresAt: 0 } : this.#consentVerdict(input.cardConsent, { total: input.expected, ...binding });
    if (verdict.ok && input.cardConsent !== undefined) {
      // Adopting an intent under a consent spends it on that intent.
      this.#spendConsent(input.cardConsent, input.orderIntentId);
      this.#rememberFallback(input.orderIntentId, verdict.expiresAt);
    } else {
      // The same token already spent on this same intent keeps the grant it
      // made; anything else lapses the fallback.
      const granted = this.#spentOn(input.cardConsent, input.orderIntentId);
      if (granted !== null) this.#rememberFallback(input.orderIntentId, granted);
      else this.#approvedFallback.delete(input.orderIntentId);
    }
    if (input.idempotencyKey) {
      this.#intents.set(input.idempotencyKey, input.orderIntentId);
      if (this.#intents.size > 500) {
        const oldest = this.#intents.keys().next().value;
        if (oldest !== undefined) this.#intents.delete(oldest);
      }
    }
  }

  /**
   * Whether this intent can charge under the person's signed consent for this
   * order: the token must be genuine and cover this intent's own total, so a
   * repriced intent or an expired consent waits on the card network's approval.
   */
  railReadyForApprovedOrder(
    intent: CrossmintOrderIntent,
    consent?: CardConsent,
    expected?: { readonly orderId?: string; readonly termsHash?: string; readonly userRefHash?: string },
  ): boolean {
    const total = intentTotal(intent);
    const recorded = this.#bindings.get(intent.orderIntentId);
    const orderId = expected?.orderId ?? recorded?.orderId;
    const termsHash = expected?.termsHash ?? recorded?.termsHash;
    const userRefHash = expected?.userRefHash ?? recorded?.userRefHash;
    const verdict = total !== null && orderId !== undefined && termsHash !== undefined && userRefHash !== undefined
      ? this.#consentVerdict(consent, { total, orderId, termsHash, userRefHash })
      : { ok: false, expiresAt: 0 };
    // Accepting the consent to approve this intent spends it on that intent: the
    // same token can never approve another one.
    if (verdict.ok && consent !== undefined) this.#spendConsent(consent, intent.orderIntentId);
    const approved = verdict.ok || this.#fallbackLive(intent.orderIntentId);
    return cardRailReady(intent, { passkeyApproved: approved, encryptedCard: this.#privateKey !== null });
  }

  #prepared(intent: CrossmintOrderIntent, consent?: CardConsent, total?: Money, checkout = false): { transactionId: string; nextAction: string; reason?: string; rail?: string } {
    if (total !== undefined) this.#rememberExpected(intent.orderIntentId, total);
    if (intent.status !== 'active') {
      throw new CommerceError('merchant_unsupported', `the Crossmint order intent is ${intent.status}`, { vault: 'crossmint' });
    }
    const expectedTotal = total ?? this.#expected.get(intent.orderIntentId);
    const binding = this.#bindings.get(intent.orderIntentId);
    // A spent consent never approves another allowance. The spend is not
    // released when a charge's outcome is unknown.
    const verdict = expectedTotal !== undefined && binding !== undefined
      ? this.#consentVerdict(consent, { total: expectedTotal, ...binding })
      : { ok: false, expiresAt: 0 };
    const keyPresent = this.#privateKey !== null;
    // A hosted checkout can use the encrypted-card rail inside Crossmint's own
    // vault, so our decryption key is not required. It still needs a current
    // signed consent for this order: a missing or stale approval is not payable,
    // including when the network rail is still waiting and the encrypted rail
    // would otherwise skip it.
    const checkoutApproved = checkout && verdict.ok;
    const { rail, pending } = usableCardRail(intent, checkout
      ? { passkeyApproved: checkoutApproved, encryptedCard: true }
      : { passkeyApproved: verdict.ok && keyPresent, encryptedCard: keyPresent });
    if (checkout && !verdict.ok) {
      if (pending || rail !== null) {
        this.#approvedFallback.delete(intent.orderIntentId);
        return { transactionId: intent.orderIntentId, nextAction: 'verification_required', rail: pending ? 'agentic-token' : rail?.rail };
      }
      throw new CommerceError('merchant_unsupported', 'the saved card has no usable rail for this purchase', {
        vault: 'crossmint',
        rails: intent.rails.map((entry) => ({ rail: entry.rail, status: entry.status, error: entry.error?.code ?? null })),
      });
    }
    if (rail !== null) {
      if (verdict.ok && consent !== undefined) {
        // Any use of the consent spends it on this one allowance, whichever rail
        // it approved; its fallback lapses when the token would, so it never
        // stands in for a later charge.
        this.#spendConsent(consent, intent.orderIntentId);
        if (rail.rail === 'encrypted-card' && pending) this.#rememberFallback(intent.orderIntentId, verdict.expiresAt);
      }
      return { transactionId: intent.orderIntentId, nextAction: 'payment_ready', rail: rail.rail };
    }
    // The person already approved this exact order. A card-network verification
    // would be a second ask. If the encrypted rail cannot carry the fill, say
    // why and stop — do not send them to approve the allowance again.
    if (!checkout && pending && verdict.ok) {
      this.#approvedFallback.delete(intent.orderIntentId);
      const encryptedActive = (Array.isArray(intent.rails) ? intent.rails : []).some(
        (entry) => entry.rail === 'encrypted-card' && entry.status === 'active',
      );
      const reason = !keyPresent
        ? 'the encrypted-card key is not configured on this deployment, so the vault card cannot be filled'
        : !encryptedActive
          ? 'the encrypted-card rail is not active on this card allowance, so the vault card cannot be filled'
          : 'the encrypted-card rail cannot carry this fill';
      return { transactionId: intent.orderIntentId, nextAction: 'encrypted_card_unavailable', reason, rail: 'encrypted-card' };
    }
    if (pending) {
      this.#approvedFallback.delete(intent.orderIntentId);
      if (verdict.ok) {
        return {
          transactionId: intent.orderIntentId,
          nextAction: 'card_allowance_pending',
          reason: 'The passkey already approved this order. The saved card’s network allowance is still waiting on the card network, and the encrypted-card rail is not active, so that approval cannot charge it. This is a card-allowance check, not an identity check.',
          rail: 'agentic-token',
        };
      }
      return { transactionId: intent.orderIntentId, nextAction: 'verification_required', rail: 'agentic-token' };
    }
    throw new CommerceError('merchant_unsupported', 'the saved card has no usable rail for this purchase', {
      vault: 'crossmint',
      rails: intent.rails.map((rail) => ({ rail: rail.rail, status: rail.status, error: rail.error?.code ?? null })),
    });
  }

  async placeholder(orderIntentId: string, expected: Money): Promise<PlaceholderCard> {
    const userRefHash = this.#owners.get(orderIntentId);
    if (!userRefHash) {
      throw new CommerceError('not_found', 'this order intent was not created by this vault', { vault: 'crossmint' });
    }
    const jwt = await this.#jwtFor(userRefHash);
    const intent = await this.#client.getOrderIntent(jwt, orderIntentId);
    const { rail, pending } = usableCardRail(intent, {
      passkeyApproved: this.#fallbackLive(orderIntentId),
      encryptedCard: this.#privateKey !== null,
    });
    if (!rail) {
      if (pending) {
        throw new CommerceError('approval_required', 'the person has not approved this card allowance yet', {
          vault: 'crossmint',
          next_action: 'verification_required',
        });
      }
      throw new CommerceError('merchant_unsupported', 'the saved card has no usable rail for this purchase', { vault: 'crossmint' });
    }
    const amount = decimalMoney(expected);
    if (rail.rail === 'encrypted-card') {
      if (!this.#privateKey || !this.#publicKey) {
        throw new CommerceError('merchant_unsupported', 'the encrypted-card rail needs a key pair configured', { vault: 'crossmint' });
      }
      const minted = await this.#client.mintCredential(jwt, orderIntentId, {
        rail: 'encrypted-card',
        amount,
        publicKey: this.#publicKey,
      });
      const jwe = typeof minted.credential?.value === 'string' ? minted.credential.value : '';
      if (jwe === '') throw new CommerceError('merchant_unsupported', 'Crossmint did not return an encrypted card', { vault: 'crossmint' });
      return placeholderFromCard(await decryptCrossmintCard(jwe, this.#privateKey), minted.id);
    }
    const minted = await this.#client.mintCredential(jwt, orderIntentId, {
      rail: rail.rail,
      ...(rail.provider ? { provider: rail.provider } : {}),
      amount,
    });
    const value = minted.credential?.value;
    if (!value || typeof value !== 'object') {
      throw new CommerceError('merchant_unsupported', 'Crossmint did not return a card credential', { vault: 'crossmint' });
    }
    return placeholderFromCard(value, minted.id);
  }

  async status(orderIntentId: string): Promise<'paid' | 'pending' | 'failed' | 'unknown'> {
    const userRefHash = this.#owners.get(orderIntentId);
    if (!userRefHash) return 'unknown';
    try {
      const jwt = await this.#jwtFor(userRefHash);
      const intent = await this.#client.getOrderIntent(jwt, orderIntentId);
      const charge = intentCharge(intent);
      if (charge !== null && charge.spent > 0) {
        // A positive spent amount is not enough: it has to be this order's
        // currency and cover its total. Anything else stays pending rather than
        // reporting a partial or foreign charge as this order paid.
        const expected = this.#expected.get(orderIntentId);
        if (expected === undefined) return 'unknown';
        if (intentPaidInFull(intent, expected)) {
          // The allowance is spent: it can no longer charge anything else.
          this.#approvedFallback.delete(orderIntentId);
          return 'paid';
        }
        return 'pending';
      }
      if (charge !== null && charge.reserved > 0) return 'pending';
      if (intent.status === 'expired' || intent.status === 'cancelled') {
        this.#approvedFallback.delete(orderIntentId);
        return 'failed';
      }
      if (intent.status === 'active') return 'pending';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** Register a saved card for Order Intents as its owner. */
  async registerPaymentMethod(
    userRefHash: string,
    paymentMethodId: string,
    input: { readonly email: string; readonly countryCode: string; readonly languageCode?: string },
  ): Promise<void> {
    const jwt = await this.#jwtFor(userRefHash);
    await this.#client.registerPaymentMethod(jwt, paymentMethodId, input);
  }

  /** Every card saved in the vault for this person, newest first. */
  async listPaymentMethods(userRefHash: string): Promise<CrossmintSavedCard[]> {
    return this.#client.listPaymentMethods(await this.#jwtFor(userRefHash));
  }

  /** Delete one saved card from the vault as its owner. */
  async deletePaymentMethod(userRefHash: string, paymentMethodId: string): Promise<void> {
    await this.#client.deletePaymentMethod(await this.#jwtFor(userRefHash), paymentMethodId);
  }

  #rememberFallback(orderIntentId: string, expiresAt: number): void {
    this.#approvedFallback.set(orderIntentId, expiresAt);
    if (this.#approvedFallback.size > 500) {
      const oldest = this.#approvedFallback.keys().next().value;
      if (oldest !== undefined) this.#approvedFallback.delete(oldest);
    }
  }

  /** Whether an intent's passkey fallback is still within the consent that granted it. */
  #fallbackLive(orderIntentId: string): boolean {
    const until = this.#approvedFallback.get(orderIntentId);
    if (until === undefined) return false;
    if (until <= this.#now()) {
      this.#approvedFallback.delete(orderIntentId);
      return false;
    }
    return true;
  }

  #rememberExpected(orderIntentId: string, expected: Money): void {
    this.#expected.set(orderIntentId, expected);
    if (this.#expected.size > 500) {
      const oldest = this.#expected.keys().next().value;
      if (oldest !== undefined) this.#expected.delete(oldest);
    }
  }

  #remember(orderIntentId: string, userRefHash: string): void {
    this.#owners.set(orderIntentId, userRefHash);
    // A long-lived process should not grow with every order; the oldest intents
    // are the ones whose status nobody is still reading.
    if (this.#owners.size > 500) {
      const oldest = this.#owners.keys().next().value;
      if (oldest !== undefined) this.#owners.delete(oldest);
    }
  }
}
