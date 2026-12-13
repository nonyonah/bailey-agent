/**
 * Buying from a store that speaks UCP, through Sapiom.
 *
 * For a merchant whose checkout the vault can pay, Sapiom drives the protocol
 * itself: we send the store's own checkout create request — currency and line
 * items, no payment data — and Sapiom opens that checkout, fills the address and
 * contact we supply wherever the store leaves them out, and pays it with the
 * person's saved card. That is why the address belongs here rather than in the
 * checkout we send: a merchant that ignores a destination from an agent still
 * gets one, and a store's own confirmation comes back as `order.outcome`.
 *
 * Only `confirmed` means an order exists. Anything else is reported as it came.
 */
import { CommerceError } from '../core/errors.ts';
import type { DeliveryAddress } from '../core/address.ts';

const BASE = 'https://api.sapiom.ai/v1';

/** The address and contact, in the field names the protocol uses. */
export interface UcpShipping {
  readonly address: {
    readonly first_name?: string;
    readonly last_name?: string;
    readonly street_address: string;
    readonly extended_address?: string;
    readonly address_locality: string;
    readonly address_region?: string;
    readonly postal_code?: string;
    readonly address_country: string;
  };
  readonly contact?: { readonly email?: string; readonly phone_number?: string };
}

/** One address as the protocol wants a destination: the person's name, split. */
export function shippingOf(address: DeliveryAddress): UcpShipping {
  const space = address.name.lastIndexOf(' ');
  const first = space > 0 ? address.name.slice(0, space) : address.name;
  const last = space > 0 ? address.name.slice(space + 1) : '';
  return {
    address: {
      first_name: first,
      ...(last ? { last_name: last } : {}),
      street_address: address.street,
      ...(address.extended ? { extended_address: address.extended } : {}),
      address_locality: address.city,
      address_region: address.state,
      ...(address.postalCode ? { postal_code: address.postalCode } : {}),
      address_country: address.country,
    },
    contact: {
      ...(address.email ? { email: address.email } : {}),
      phone_number: address.phone,
    },
  };
}

export interface UcpPurchaseRequest {
  readonly origin: string;
  /** The merchant's name, shown to the person who confirms the purchase. */
  readonly name?: string;
  readonly countryCode?: string;
  readonly currency: string;
  readonly items: readonly { readonly id: string; readonly quantity: number }[];
  readonly shipping: UcpShipping;
  /** The same key for a retry of the same purchase: a new one is a second purchase. */
  readonly idempotencyKey: string;
}

/** Where a purchase stands, as the vault's own next-action vocabulary says it. */
export type UcpPurchaseStep = 'approval' | 'security_code' | 'payment_ready' | 'closed' | 'waiting' | 'unknown';

export interface UcpPurchase {
  readonly transactionId: string;
  readonly step: UcpPurchaseStep;
  /** The vault's own word, kept so a caller can see what it decided. */
  readonly nextAction: string;
  /** Where the person approves it, when a person is who has to act. */
  readonly approvalUrl?: string;
  /** The merchant's confirmation: `outcome` is `confirmed` only when an order exists. */
  readonly order?: { readonly outcome: string; readonly id?: string; readonly label?: string; readonly permalinkUrl?: string };
  readonly total?: { readonly amount: string; readonly currency: string };
}

export interface SetupLinkInput {
  readonly email?: string;
  readonly returnUrl?: string;
  readonly minutes?: number;
  readonly budget?: { readonly value: string; readonly currency: string };
}

export interface MerchantCheck {
  readonly supported: boolean;
  readonly protocol: string | null;
}

export interface UcpPurchases {
  readonly id: 'sapiom';
  merchant(origin: string): Promise<MerchantCheck>;
  buy(request: UcpPurchaseRequest): Promise<UcpPurchase>;
  transaction(transactionId: string): Promise<UcpPurchase>;
  /** The one-time page where a person adds a card and a budget. */
  setupLink(input?: SetupLinkInput): Promise<{ readonly url: string }>;
}

interface RawTransaction {
  id?: string;
  nextAction?: { type?: string; actor?: string; url?: string };
  purchase?: { total?: { amount?: string; currency?: string } };
  order?: { outcome?: string; id?: string; label?: string; permalinkUrl?: string } | null;
}

const STEPS: Record<string, UcpPurchaseStep> = {
  approval: 'approval',
  buyer_security_code: 'security_code',
  payment_ready: 'payment_ready',
  closed: 'closed',
  wait: 'waiting',
};

function readPurchase(raw: RawTransaction): UcpPurchase {
  const next = raw.nextAction ?? {};
  const order = raw.order ?? null;
  const total = raw.purchase?.total;
  return {
    transactionId: String(raw.id ?? ''),
    step: STEPS[next.type ?? ''] ?? 'unknown',
    nextAction: next.type ?? 'unknown',
    ...(next.url && next.actor === 'human' ? { approvalUrl: next.url } : {}),
    ...(order?.outcome
      ? {
          order: {
            outcome: order.outcome,
            ...(order.id ? { id: order.id } : {}),
            ...(order.label ? { label: order.label } : {}),
            ...(order.permalinkUrl ? { permalinkUrl: order.permalinkUrl } : {}),
          },
        }
      : {}),
    ...(total?.amount && total.currency ? { total: { amount: total.amount, currency: total.currency } } : {}),
  };
}

interface Refusal {
  code?: string;
  message?: string;
  field?: string;
  cardReason?: string;
}

function refusal(status: number, body: Refusal): CommerceError {
  const code = body.code ?? '';
  const message = body.message ?? `the vault refused the request (${status})`;
  const details = { vault: 'sapiom', vault_code: code || null };
  if (status === 429 || code === 'rate_limited') return new CommerceError('rate_limited', message, details);
  // No card, or a card still waiting on its setup page: one link fixes both, and
  // the caller mints it. Nothing is charged, so this is an approval and not a
  // failure.
  if (code === 'no_saved_card' || code === 'setup_pending' || code === 'card_unavailable' || code === 'no_card_route') {
    return new CommerceError('approval_required', message, { ...details, card_reason: body.cardReason ?? null });
  }
  if (code === 'invalid_purchase' || code === 'field_required' || code === 'field_not_allowed' || code === 'invalid_request') {
    return new CommerceError('invalid_input', message, { ...details, ...(body.field ? { field: body.field } : {}) });
  }
  return new CommerceError('merchant_unsupported', message, details);
}

/** The hostname a merchant check asks about: an origin minus its `www.`. */
function domainOf(origin: string): string {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    throw new CommerceError('invalid_input', `${origin} is not a store address`);
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new CommerceError('invalid_input', `${origin} is not a store address`);
  return host.startsWith('www.') ? host.slice(4) : host;
}

export class SapiomPurchases implements UcpPurchases {
  readonly id = 'sapiom' as const;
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
    if (!response.ok) throw refusal(response.status, parsed as Refusal);
    return parsed as T;
  }

  async merchant(origin: string): Promise<MerchantCheck> {
    const data = await this.#call<{ status?: string; protocol?: { name?: string } | null }>(
      `/transaction-compatibility?domain=${encodeURIComponent(domainOf(origin))}`,
    );
    return {
      supported: data.status === 'supported',
      protocol: typeof data.protocol?.name === 'string' ? data.protocol.name : null,
    };
  }

  async buy(request: UcpPurchaseRequest): Promise<UcpPurchase> {
    const raw = await this.#call<RawTransaction>('/transactions', {
      method: 'POST',
      headers: { 'idempotency-key': request.idempotencyKey },
      body: JSON.stringify({
        purchase: {
          type: 'ucp_checkout',
          merchant: {
            origin: request.origin,
            ...(request.name ? { name: request.name } : {}),
            ...(request.countryCode ? { countryCode: request.countryCode } : {}),
          },
          checkout: {
            currency: request.currency,
            line_items: request.items.map((item) => ({ item: { id: item.id }, quantity: item.quantity })),
          },
        },
        shipping: request.shipping,
        funding: { source: 'external_card' },
      }),
    });
    if (!raw.id) throw new CommerceError('merchant_unsupported', 'the vault did not return a transaction', { vault: 'sapiom' });
    return readPurchase(raw);
  }

  async transaction(transactionId: string): Promise<UcpPurchase> {
    return readPurchase(await this.#call<RawTransaction>(`/transactions/${encodeURIComponent(transactionId)}`));
  }

  async setupLink(input: SetupLinkInput = {}): Promise<{ readonly url: string }> {
    const raw = await this.#call<{ url?: string }>('/payment-cards/setup-links', {
      method: 'POST',
      body: JSON.stringify({
        ...(input.email ? { cardholderEmail: input.email } : {}),
        ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}),
        ...(input.minutes !== undefined ? { expiresInMinutes: input.minutes } : {}),
        ...(input.budget ? { budget: { amount: input.budget } } : {}),
      }),
    });
    if (typeof raw.url !== 'string' || raw.url === '') {
      throw new CommerceError('merchant_unsupported', 'the vault did not return a setup link', { vault: 'sapiom' });
    }
    return { url: raw.url };
  }
}

/** The vault, when the operator gave this deployment a user key. */
export function purchasesFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): UcpPurchases | null {
  const key = env.SAPIOM_USER_KEY;
  if (typeof key !== 'string' || key.trim().length < 20) return null;
  return new SapiomPurchases(key.trim(), fetchImpl);
}
