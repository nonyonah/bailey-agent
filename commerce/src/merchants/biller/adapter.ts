/**
 * A biller, wearing the same interface as a store.
 *
 * An agent should not have to know whether it is buying rice or airtime: the SKUs are
 * products, `search` finds them, `quote` states one price, and `startOrder` sends the
 * top-up. What differs from a shop is entirely inside this file — no cart, no
 * delivery, no page, and a price that cannot change between quote and order because
 * the catalogue states it.
 */
import { CommerceError } from '../../core/errors.ts';
import type { Money } from '../../core/money.ts';
import { hashTerms } from '../../core/ids.ts';
import type {
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantStatus,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import type { OrderMode } from '../../core/merchant.ts';
import type { BillerProvider, BillerSku } from '../../billers/types.ts';
import { normalizeRecipient } from '../../billers/recipients.ts';

// A literal, because parseMoney refuses zero and a fee of nothing is a real value.
const ZERO: Money = { currency: 'NGN', units: 0 };
const QUOTE_TTL_MS = 15 * 60 * 1000;

export class BillerAdapter implements MerchantAdapter {
  readonly id = 'biller';
  // Nothing to drive: the provider sends the top-up, so there is no page and no
  // handoff for a person to complete.
  readonly modes: readonly OrderMode[] = ['handoff'];
  // No payment rail applies: the provider charges our own account, not a processor.
  readonly rails = [] as const;
  // No domain is ever opened for a biller.
  readonly allowlist: readonly string[] = [];

  readonly #skus: readonly BillerSku[];
  readonly #provider: BillerProvider;

  constructor(skus: readonly BillerSku[], provider: BillerProvider) {
    this.#skus = skus;
    this.#provider = provider;
  }

  #sku(itemId: string): BillerSku {
    const id = itemId.startsWith('biller:') ? itemId.slice('biller:'.length) : itemId;
    const sku = this.#skus.find((entry) => entry.id === id);
    if (!sku) throw new CommerceError('not_found', 'unknown item id');
    return sku;
  }

  #asSearchItem(sku: BillerSku) {
    return {
      id: `biller:${sku.id}`,
      merchant: this.id,
      title: sku.title,
      price: sku.amount,
      image: '',
      url: '',
    };
  }

  async search(input: SearchInput, _context: MerchantContext): Promise<SearchResult> {
    const needle = input.query.trim().toLowerCase();
    const items = this.#skus
      .filter((sku) => input.category === undefined || sku.kind === input.category)
      .filter((sku) => needle === '' || `${sku.title} ${sku.network} ${sku.kind}`.toLowerCase().includes(needle))
      .slice(0, input.limit)
      .map((sku) => this.#asSearchItem(sku));
    return { items, cached: false };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const sku = this.#sku(id);
    return { ...this.#asSearchItem(sku), variants: [], addOns: [] };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    const sku = this.#sku(request.itemId);
    if (request.quantity !== 1) {
      // One order is one top-up. Two of the same SKU is two orders, and pretending
      // otherwise would state a total we cannot deliver in one call.
      throw new CommerceError('invalid_input', 'a biller order is one top-up; quote them separately');
    }
    if (!request.recipient) {
      throw new CommerceError('invalid_input', `a ${sku.kind} order needs a recipient`, { at: 'recipient' });
    }
    const recipient = normalizeRecipient(sku.kind, request.recipient);
    const now = Date.now();
    return {
      merchant: this.id,
      itemId: `biller:${sku.id}`,
      title: sku.title,
      quantity: 1,
      unitPrice: sku.amount,
      subtotal: sku.amount,
      // The provider charges the stated price; there is no delivery to price and no
      // service fee, and saying zero is the truth rather than a placeholder.
      fees: { delivery: ZERO, service: ZERO, other: [] },
      total: sku.amount,
      totalIsFinal: true,
      paymentMethod: 'biller',
      mode: 'handoff',
      delivery: { summary: `sent to ${recipient.local}`, targetHash: hashTerms({ recipient: recipient.local }) },
      recipient: recipient.local,
      createdAt: now,
      expiresAt: now + QUOTE_TTL_MS,
    };
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    const terms = request.terms;
    if (!this.#provider.enabled) {
      throw new CommerceError('rail_unavailable', 'the biller is off; no provider is configured');
    }
    const sku = this.#sku(terms.itemId);
    const recipient = normalizeRecipient(sku.kind, terms.recipient ?? '');
    // The quote's hash is stable, so a retry of the same order is the same request id
    // to the provider rather than a second top-up.
    const requestId = `topup_${hashTerms(terms).slice(0, 32)}`;
    const payment = await this.#provider.pay({ sku, recipient }, requestId);
    if (payment.kind === 'failed') {
      throw new CommerceError('payment_failed', 'the provider refused the top-up', { provider: this.#provider.id });
    }
    // Reference and request id travel together so a later requery can ask about this
    // exact top-up; an order that cannot be requeried is one we cannot resolve.
    return { merchantOrderId: `${payment.reference}:${requestId}` };
  }

  async getStatus(ref: MerchantOrderRef): Promise<MerchantStatus | null> {
    const [reference, requestId] = ref.merchantOrderId.split(':');
    if (!reference || !requestId) return null;
    const payment = await this.#provider.status(reference, requestId);
    if (!payment) return null;
    // A top-up the provider has not resolved is not a fact this adapter can state:
    // null keeps the order where it is for the worker to requery, rather than moving
    // it to a status the evidence does not support.
    if (payment.kind !== 'paid' && payment.kind !== 'failed') return null;
    return { status: payment.kind === 'paid' ? 'placed' : 'failed', detail: `provider says ${payment.kind}` };
  }
}
