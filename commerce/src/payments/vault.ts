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
import { compareMoney, type Money } from '../core/money.ts';

/**
 * What the vault says about a merchant. `unknown` is a third state on purpose: the
 * live API answers it when it could not answer at all — `fetch_failed`,
 * `upstream_error`, `invalid_profile` — and calling that `unsupported` would tell a
 * person a merchant can never be paid when the truth is that we could not ask.
 */
export interface MerchantCheck {
  readonly kind: 'supported' | 'unsupported' | 'unknown';
  /** Why, when the vault says: `no_manifest` is a fact about the merchant, `upstream_error` one about us. */
  readonly reason?: string;
}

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
}

export interface CardVault {
  readonly id: 'sapiom' | 'none';
  readonly enabled: boolean;
  merchantCheck(domain: string): Promise<MerchantCheck>;
  prepare(purchase: CardVaultPurchase, maxSpend: Money, idempotencyKey: string): Promise<{ transactionId: string; nextAction: string; approvalUrl?: string }>;
  placeholder(transactionId: string, expected: Money): Promise<PlaceholderCard>;
  status(transactionId: string): Promise<'paid' | 'pending' | 'failed' | 'unknown'>;
}

/** Off is the default, and off means the brand checkout is a handoff, not a card charge. */
export class DisabledVault implements CardVault {
  readonly id = 'none' as const;
  readonly enabled = false;

  async merchantCheck(_domain: string): Promise<MerchantCheck> {
    return { kind: 'unsupported', reason: 'vault_disabled' };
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
    const data = await this.#call<{ status?: string; reason?: string | null }>(
      `/transaction-compatibility?domain=${encodeURIComponent(domain)}`,
    );
    // Live answers name the answer `status`; the field the fixture invented was never
    // sent, so a real merchant would have read as unpayable while looking settled.
    const kind = data.status === 'supported' ? 'supported' : data.status === 'unsupported' ? 'unsupported' : 'unknown';
    return { kind, ...(typeof data.reason === 'string' && data.reason !== '' ? { reason: data.reason } : {}) };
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

export function vaultFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): CardVault {
  if (env.COMMERCE_CARD_VAULT !== 'sapiom') return new DisabledVault();
  const key = env.SAPIOM_USER_KEY;
  if (!key) return new DisabledVault();
  return new SapiomVault(key, fetchImpl);
}
