/**
 * Buying one thing from a store that speaks UCP.
 *
 * Three steps, in the order a person would take them: find the item the store
 * actually sells, check that the vault can pay this merchant, then hand the
 * store's own checkout — currency and line items, nothing else — to the vault
 * and let it drive the protocol with the person's address and card.
 *
 * The store names the item and the price both times: `search` here, and its
 * checkout at the vault. Nothing in this module invents either.
 */
import { CommerceError } from '../../core/errors.ts';
import { isCurrency, type Currency, type Money } from '../../core/money.ts';
import type { DeliveryAddress } from '../../core/address.ts';
import { shippingOf, type UcpPurchase, type UcpPurchases } from '../../payments/sapiom.ts';
import { UcpMerchant, type UcpProfile } from './client.ts';

export interface BuyItem {
  readonly id: string;
  readonly quantity: number;
  readonly title?: string;
  /** Minor units plus currency, as the store stated them. */
  readonly price?: { readonly amount: number; readonly currency: string };
}

export interface BuyRequest {
  readonly origin: string;
  readonly profile: UcpProfile;
  readonly address: DeliveryAddress;
  /** The agent's own profile URI, sent so the store knows who is asking. */
  readonly agentProfile: string;
  readonly idempotencyKey: string;
  readonly merchantName?: string;
  readonly countryCode?: string;
  /** What to look for, when the caller named a thing rather than a variant. */
  readonly query?: string;
  /** What to buy, when the caller already knows the store's own ids. */
  readonly items?: readonly { readonly id: string; readonly quantity: number }[];
  readonly currency?: string;
}

export interface BuyDeps {
  readonly payments: UcpPurchases;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * Asked with what the store states, before the vault opens a transaction. A
   * purchase above the person's own ceiling is refused here, while nothing exists
   * to pay yet.
   */
  readonly beforeSpend?: (input: { readonly amount: Money; readonly merchant: string }) => Promise<void>;
}

export interface BoughtAtUcpStore {
  readonly store: { readonly origin: string; readonly name?: string };
  readonly items: readonly BuyItem[];
  readonly currency: string;
  readonly transaction: UcpPurchase;
}

interface FoundProduct {
  readonly title?: unknown;
  readonly variants?: readonly { readonly id?: unknown; readonly price?: { readonly amount?: unknown; readonly currency?: unknown } }[];
}

function firstVariant(product: FoundProduct | undefined): { id: string; title?: string; price?: { amount: number; currency: string } } | null {
  for (const variant of product?.variants ?? []) {
    if (typeof variant?.id !== 'string' || variant.id === '') continue;
    const amount = variant.price?.amount;
    const currency = variant.price?.currency;
    const priced = typeof amount === 'number' && typeof currency === 'string' && currency !== '';
    return {
      id: variant.id,
      ...(typeof product?.title === 'string' && product.title !== '' ? { title: product.title } : {}),
      ...(priced ? { price: { amount: amount as number, currency: currency as string } } : {}),
    };
  }
  return null;
}

/**
 * Find what the person asked for. A store that answers nothing is a store that
 * does not sell it, and saying so is the whole job here.
 */
async function find(merchant: UcpMerchant, query: string, context: { countryCode?: string; currency?: string }): Promise<BuyItem> {
  const found = (await merchant.search(query, {
    ...(context.countryCode ? { country: context.countryCode } : {}),
    ...(context.currency ? { currency: context.currency } : {}),
  })) as { products?: readonly FoundProduct[] };
  const product = (found.products ?? [])[0];
  const variant = firstVariant(product);
  if (!variant) {
    throw new CommerceError('not_found', `this store has nothing matching "${query}"`, { store: merchant.profile.endpoint });
  }
  return { id: variant.id, quantity: 1, ...(variant.title ? { title: variant.title } : {}), ...(variant.price ? { price: variant.price } : {}) };
}

export async function buyAtUcpStore(deps: BuyDeps, request: BuyRequest): Promise<BoughtAtUcpStore> {
  const merchant = new UcpMerchant({
    profile: request.profile,
    agentProfile: request.agentProfile,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
  });

  const named = (request.items ?? []).filter((item) => item.id !== '');
  if (named.length === 0 && !request.query) {
    throw new CommerceError('invalid_input', 'say what to buy: a search, or the store’s own item ids');
  }

  const found: BuyItem[] = named.length > 0
    ? named.map((item) => ({ id: item.id, quantity: item.quantity }))
    : [await find(merchant, String(request.query), { ...(request.countryCode ? { countryCode: request.countryCode } : {}), ...(request.currency ? { currency: request.currency } : {}) })];

  const stated = found.find((item) => item.price)?.price?.currency;
  const currency = (stated ?? request.currency ?? 'NGN').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new CommerceError('invalid_input', 'a currency is a three-letter ISO code, such as NGN or USD');
  }

  // A merchant the vault has no manifest for is one its own UCP checkout would
  // refuse at the payment step, after the checkout was already opened.
  // The price the store itself states, when it states one for every item. Shipping
  // and tax only arrive with the vault's total, which is checked again after it.
  let floor = 0;
  let everyItemPriced = isCurrency(currency);
  if (everyItemPriced) {
    for (const item of found) {
      if (!item.price || item.price.currency.toUpperCase() !== currency) { everyItemPriced = false; break; }
      floor += item.price.amount * item.quantity;
    }
  }
  if (everyItemPriced && floor > 0 && deps.beforeSpend) {
    await deps.beforeSpend({ amount: { currency: currency as Currency, units: floor }, merchant: request.origin });
  }

  const check = await deps.payments.merchant(request.origin);
  if (!check.supported) {
    throw new CommerceError(
      'merchant_unsupported',
      `${request.origin} speaks UCP, but the vault has no way to pay it yet`,
      { store: request.origin, protocol: check.protocol },
    );
  }

  const transaction = await deps.payments.buy({
    origin: request.origin,
    ...(request.merchantName ? { name: request.merchantName } : {}),
    ...(request.countryCode ? { countryCode: request.countryCode } : {}),
    currency,
    items: found.map((item) => ({ id: item.id, quantity: item.quantity })),
    shipping: shippingOf(request.address),
    idempotencyKey: request.idempotencyKey,
  });

  return {
    store: { origin: request.origin, ...(request.merchantName ? { name: request.merchantName } : {}) },
    items: found,
    currency,
    transaction,
  };
}
