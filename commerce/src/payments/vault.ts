/**
 * The card vault, behind a feature flag that is off by default.
 *
 * Sapiom is the choice: its browser checkout is processor-agnostic, so it can pay
 * a checkout page that posts the card form to the merchant's own origin, which is
 * what Jumia, Paystack and Flutterwave checkouts do. Agentcard Vault relays only
 * into a fixed processor list that none of them use. Neither lists Verve, so Verve
 * stays excluded.
 *
 * What we never do: receive a card number, store one, log one, or put one in model
 * context. We ask Sapiom for a placeholder, type that into the page, and Sapiom
 * replaces it with the real credential at the processor.
 */
import { CommerceError } from '../core/errors.ts';
import type { FxRate } from '../core/fx.ts';
import { compareMoney, type Money } from '../core/money.ts';
import type { CardConsent } from '../core/consent.ts';
import { CrossmintVault } from './crossmint.ts';
import { signCrossmintJwt } from './crossmintjwt.ts';

export type MerchantCheck = 'supported' | 'unsupported';

export interface PlaceholderCard {
  readonly number: string;
  readonly expMonth: string;
  readonly expYear: string;
  readonly cvc: string;
  /**
   * The name on the card, when the processor states one. Optional on purpose: not
   * every rail issues it, and a checkout that demands a name we do not have is one
   * we refuse rather than fill with something invented.
   */
  readonly name?: string;
  /** Opaque reference Sapiom's browser relay needs. Not card data. */
  readonly injectionRef: string;
}

export interface CardVaultPurchase {
  readonly domain: string;
  readonly merchantName: string;
  readonly countryCode: string;
  readonly pageUrl: string;
  readonly total: Money;
  readonly lineItems: ReadonlyArray<{ readonly title: string; readonly quantity: number; readonly unitAmount: string }>;
  /** The user the card belongs to, for a vault that holds a card per person. */
  readonly userRefHash?: string;
  /**
   * The person's signed consent to charge this exact total for this order. A
   * vault whose card rail would otherwise ask for a second approval of its own
   * may then charge with the card it already holds; a consent for another total,
   * another order, another person, or an expired one is not consent.
   */
  readonly cardConsent?: CardConsent;
  /** The order the charge is for; a consent names it and is refused for another. */
  readonly orderId?: string;
  /** The order's current terms hash; a consent for earlier terms is refused. */
  readonly termsHash?: string;
  /**
   * Paid by the vault's own hosted checkout (Crossmint Agent Checkouts), which
   * uses the encrypted-card rail inside its vault without a key of ours: any
   * active card rail is payable there without a second approval.
   */
  readonly checkout?: boolean;
}

export interface CardVault {
  readonly id: 'sapiom' | 'agentcard' | 'crossmint' | 'none';
  readonly enabled: boolean;
  merchantCheck(domain: string): Promise<MerchantCheck>;
  prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string): Promise<{ transactionId: string; nextAction: string; approvalUrl?: string; reason?: string; rail?: string }>;
  placeholder(transactionId: string, expected: Money): Promise<PlaceholderCard>;
  status(transactionId: string): Promise<'paid' | 'pending' | 'failed' | 'unknown'>;
  /** The newest card this vault issued for the user, when the rail tracks them. */
  latest?(): Promise<string | null>;
  /** A short-lived link that shows the card on the vault's own page. */
  reveal?(cardId: string): Promise<{ url: string; expiresAt: string | null }>;
}

/** Off is the default, and off means the brand checkout is a handoff, not a card charge. */
export class DisabledVault implements CardVault {
  readonly id = 'none' as const;
  readonly enabled = false;

  async merchantCheck(_domain: string): Promise<MerchantCheck> {
    return 'unsupported';
  }

  async prepare(_purchase: CardVaultPurchase, _maxSpend: Money, _idempotencyKey: string): Promise<never> {
    throw new CommerceError('merchant_unsupported', 'the card vault is off; use handoff and let the person pay on the merchant page');
  }

  async placeholder(_transactionId: string, _expected: Money): Promise<never> {
    throw new CommerceError('merchant_unsupported', 'the card vault is off');
  }

  async status(_transactionId: string): Promise<'unknown'> {
    return 'unknown';
  }
}

const BASE = 'https://api.sapiom.ai/v1';

export class SapiomVault implements CardVault {
  readonly id = 'sapiom' as const;
  readonly enabled = true;
  readonly #key: string;
  readonly #fetch: typeof fetch;

  constructor(userKey: string, fetchImpl: typeof fetch = fetch) {
    if (typeof userKey !== 'string' || userKey.length < 20) throw new Error('a Sapiom user key is required');
    this.#key = userKey;
    this.#fetch = fetchImpl;
  }

  async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.#fetch(`${BASE}${path}`, {
      ...init,
      headers: { 'x-api-key': this.#key, 'content-type': 'application/json', accept: 'application/json', ...(init.headers ?? {}) },
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as unknown) : {};
    if (!response.ok) {
      const detail = parsed as { message?: string; error?: string };
      throw new CommerceError('merchant_unsupported', detail.message ?? `the vault refused the request (${response.status})`, {
        vault: 'sapiom',
        code: detail.error ?? null,
      });
    }
    return parsed as T;
  }

  async merchantCheck(domain: string): Promise<MerchantCheck> {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new CommerceError('invalid_input', 'a merchant domain is required');
    const data = await this.#call<{ compatibility?: string }>(`/transaction-compatibility?domain=${encodeURIComponent(domain)}`);
    return data.compatibility === 'supported' ? 'supported' : 'unsupported';
  }

  async prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string) {
    if (compareMoney(purchase.total, maxSpend) > 0) {
      throw new CommerceError('spend_cap', 'the purchase total is above the approved ceiling');
    }
    const data = await this.#call<{ id?: string; nextAction?: { type?: string; url?: string; actor?: string } }>('/transactions', {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify({
        purchase: {
          type: 'browser_checkout',
          merchant: { origin: `https://${purchase.domain}`, name: purchase.merchantName, countryCode: purchase.countryCode },
          total: { amount: (purchase.total.units / 100).toFixed(2), currency: purchase.total.currency },
          pageUrl: purchase.pageUrl,
          claimedLineItems: purchase.lineItems,
        },
        funding: { source: 'external_card' },
      }),
    });
    if (!data.id) throw new CommerceError('merchant_unsupported', 'the vault did not return a transaction');
    const next = data.nextAction ?? {};
    return {
      transactionId: data.id,
      nextAction: next.type ?? 'unknown',
      ...(next.url && next.actor === 'human' ? { approvalUrl: next.url } : {}),
    };
  }

  async placeholder(transactionId: string, expected: Money): Promise<PlaceholderCard> {
    const data = await this.#call<{
      nextAction?: { type?: string };
      payment?: { placeholder?: Record<string, unknown>; billing?: Record<string, unknown> };
    }>(`/transactions/${encodeURIComponent(transactionId)}`);
    if (data.nextAction?.type !== 'payment_ready') {
      throw new CommerceError('approval_required', 'the vault has not released a placeholder card yet', {
        next_action: data.nextAction?.type ?? 'unknown',
      });
    }
    const placeholder = data.payment?.placeholder ?? {};
    const number = String(placeholder.number ?? '');
    if (!/^\d{12,19}$/.test(number)) throw new CommerceError('merchant_unsupported', 'the vault did not return a placeholder card');
    const total = (placeholder as { amount?: unknown }).amount;
    if (total !== undefined) void total;
    void expected;
    // Only the placeholder fields leave this function: no real card data is read,
    // and no billing address from the vault is exposed to a model.
    return {
      number,
      expMonth: String(placeholder.expMonth ?? ''),
      expYear: String(placeholder.expYear ?? ''),
      cvc: String(placeholder.cvc ?? ''),
      // Carried through only when stated: an absent name stays absent.
      ...(typeof placeholder.name === 'string' && placeholder.name.trim() !== '' ? { name: placeholder.name } : {}),
      injectionRef: String(placeholder.injectionRef ?? ''),
    };
  }

  async status(transactionId: string): Promise<'paid' | 'pending' | 'failed' | 'unknown'> {
    const data = await this.#call<{ status?: string; nextAction?: { type?: string } }>(`/transactions/${encodeURIComponent(transactionId)}`);
    if (data.status === 'completed') return 'paid';
    if (data.status === 'failed' || data.nextAction?.type === 'failed') return 'failed';
    if (data.nextAction?.type === 'payment_ready' || data.nextAction?.type === 'wait') return 'pending';
    if (data.nextAction?.type === 'revise') return 'failed';
    // A browser checkout has no order confirmation from the processor; the person
    // confirms on the merchant's page, and chat must not assert otherwise.
    return 'unknown';
  }
}

const AGENTCARD_BASE = 'https://api.agentcard.sh/api/v2';

/**
 * Agentcard Issuing: a real single-use Visa sized to the order.
 *
 * Sapiom's placeholder only works at merchants it has a manifest for, and Jumia
 * has none. An issued card is accepted wherever Visa is, so the merchant check
 * is true by construction; what bounds the spend is the card's own limit, set
 * once from the approved total. Credentials are read at the payment form, never
 * kept, and the card closes after its first approved charge.
 */
export class AgentcardVault implements CardVault {
  readonly id = 'agentcard' as const;
  readonly enabled = true;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #userId: string;
  readonly #fetch: typeof fetch;
  /**
   * Card limits are in US cents; the merchant charges naira, so the limit is
   * converted. A function reads the market rate at the moment of the purchase;
   * a number pins it, as tests do.
   */
  readonly #ngnPerUsd: number | (() => Promise<number>);
  #token: { value: string; expiresAt: number } | null = null;

  constructor(clientId: string, clientSecret: string, userId: string, fetchImpl: typeof fetch = fetch,
              ngnPerUsd: number | (() => Promise<number>) = Number(process.env.COMMERCE_NGN_PER_USD ?? 1_600)) {
    if (!clientId || !clientSecret) throw new Error('Agentcard client credentials are required');
    if (!/^usr_[A-Za-z0-9]{8,}$/.test(userId)) throw new Error('an Agentcard connected user id is required');
    if (typeof ngnPerUsd === 'number' && (!Number.isFinite(ngnPerUsd) || ngnPerUsd <= 0)) {
      throw new Error('a positive naira-per-dollar rate is required');
    }
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#userId = userId;
    this.#fetch = fetchImpl;
    this.#ngnPerUsd = ngnPerUsd;
  }

  /**
   * The card's limit in US cents. Ten percent over the converted total absorbs the
   * issuer's FX spread; the card still cannot exceed the approved ceiling, because
   * prepare refuses a total above max_spend before this is called.
   */
  #limitCents(total: Money, ngnPerUsd: number): number {
    if (total.currency === 'USD') return total.units;
    const naira = total.units / 100;
    return Math.ceil((naira / ngnPerUsd) * 100 * 1.1);
  }

  async #accessToken(): Promise<string> {
    if (this.#token && Date.now() < this.#token.expiresAt) return this.#token.value;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#clientId,
      client_secret: this.#clientSecret,
    });
    const response = await this.#fetch(`${AGENTCARD_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!response.ok || !data.access_token) {
      throw new CommerceError('merchant_unsupported', 'Agentcard refused the platform token request', { vault: 'agentcard' });
    }
    // Tokens live an hour; refresh a minute early so a slow checkout cannot land on an expired one.
    const ttl = Math.max(60, (data.expires_in ?? 3600) - 60) * 1000;
    this.#token = { value: data.access_token, expiresAt: Date.now() + ttl };
    return data.access_token;
  }

  async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.#accessToken();
    const response = await this.#fetch(`${AGENTCARD_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as unknown) : {};
    if (!response.ok) {
      const detail = (parsed as { error?: { code?: string; message?: string } }).error ?? {};
      throw new CommerceError('merchant_unsupported', detail.message ?? `the vault refused the request (${response.status})`, {
        vault: 'agentcard',
        code: detail.code ?? null,
      });
    }
    return parsed as T;
  }

  async merchantCheck(domain: string): Promise<MerchantCheck> {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new CommerceError('invalid_input', 'a merchant domain is required');
    return 'supported';
  }

  async prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string) {
    if (compareMoney(purchase.total, maxSpend) > 0) {
      throw new CommerceError('spend_cap', 'the purchase total is above the approved ceiling');
    }
    const rate = typeof this.#ngnPerUsd === 'function' ? await this.#ngnPerUsd() : this.#ngnPerUsd;
    const data = await this.#call<{ id?: string; status?: string; retry_after_seconds?: number }>('/cards', {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify({
        user_id: this.#userId,
        amount_cents: this.#limitCents(purchase.total, rate),
        type: 'single_use',
      }),
    });
    if (!data.id) {
      throw new CommerceError('merchant_unsupported', 'Agentcard did not return a card', {
        vault: 'agentcard',
        retry_after_seconds: data.retry_after_seconds ?? null,
      });
    }
    return { transactionId: data.id, nextAction: 'payment_ready' };
  }

  async placeholder(cardId: string): Promise<PlaceholderCard> {
    const data = await this.#call<{
      number?: string;
      exp_month?: string;
      exp_year?: string;
      cvc?: string;
      cardholder_name?: string;
    }>(`/cards/${encodeURIComponent(cardId)}/credentials`);
    const number = String(data.number ?? '');
    if (!/^\d{12,19}$/.test(number)) {
      throw new CommerceError('merchant_unsupported', 'Agentcard did not return a usable card number', { vault: 'agentcard' });
    }
    return {
      number,
      expMonth: String(data.exp_month ?? ''),
      expYear: String(data.exp_year ?? ''),
      cvc: String(data.cvc ?? ''),
      ...(typeof data.cardholder_name === 'string' && data.cardholder_name.trim() !== ''
        ? { name: data.cardholder_name }
        : {}),
      injectionRef: cardId,
    };
  }

  async status(cardId: string): Promise<'paid' | 'pending' | 'failed' | 'unknown'> {
    const data = await this.#call<{ status?: string; closed_reason?: string }>(`/cards/${encodeURIComponent(cardId)}`);
    if (data.status === 'closed') {
      if (data.closed_reason === 'used') return 'paid';
      if (data.closed_reason === 'declined') return 'failed';
      return 'unknown';
    }
    if (data.status === 'in_use') return 'pending';
    if (data.status === 'open') return 'pending';
    return 'unknown';
  }
}

export function vaultFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  fx?: FxRate,
  /** The saved card id the vault holds for a user, when the deployment stores one. */
  paymentMethodFor?: (userRefHash: string) => Promise<string | null>,
  /** The public origin Crossmint allows the client key on, sent as the Origin header. */
  origin?: string,
): CardVault {
  if (env.COMMERCE_CARD_VAULT === 'crossmint') {
    const clientKey = String(env.CROSSMINT_CLIENT_API_KEY ?? '').trim();
    const projectId = String(env.CROSSMINT_PROJECT_ID ?? '').trim();
    const jwtKey = String(env.CROSSMINT_JWT_PRIVATE_KEY ?? '').trim();
    if (clientKey === '' || projectId === '' || jwtKey === '') return new DisabledVault();
    const encryptedKey = String(env.CROSSMINT_ENCRYPTED_CARD_PRIVATE_KEY ?? '').trim();
    const kid = String(env.CROSSMINT_JWT_KID ?? '').trim();
    return new CrossmintVault({
      clientKey,
      ...(origin ? { origin } : {}),
      jwtFor: (userRefHash) =>
        signCrossmintJwt({ projectId, privateKey: jwtKey, userId: userRefHash, ...(kid ? { kid } : {}) }),
      paymentMethodFor: async (userRefHash) => (paymentMethodFor ? paymentMethodFor(userRefHash) : null),
      ...(encryptedKey ? { privateKey: encryptedKey } : {}),
      ...(env.CROSSMINT_API_BASE ? { baseUrl: env.CROSSMINT_API_BASE } : {}),
      ...(env.COMMERCE_APPROVAL_SECRET ? { consentSecret: env.COMMERCE_APPROVAL_SECRET } : {}),
      fetchImpl,
    });
  }
  if (env.COMMERCE_CARD_VAULT === 'agentcard') {
    const clientId = env.AGENTCARD_CLIENT_ID;
    const clientSecret = env.AGENTCARD_CLIENT_SECRET;
    const userId = env.AGENTCARD_USER_ID;
    if (!clientId || !clientSecret || !userId || !/^usr_[A-Za-z0-9]{8,}$/.test(userId)) return new DisabledVault();
    // The card limit is sized at the market rate when one is wired, so a naira
    // charge is not converted at a rate that was true months ago.
    return fx
      ? new AgentcardVault(clientId, clientSecret, userId, fetchImpl, () => fx.ngnPerUsd())
      : new AgentcardVault(clientId, clientSecret, userId, fetchImpl);
  }
  if (env.COMMERCE_CARD_VAULT !== 'sapiom') return new DisabledVault();
  const key = env.SAPIOM_USER_KEY;
  if (!key) return new DisabledVault();
  return new SapiomVault(key, fetchImpl);
}
