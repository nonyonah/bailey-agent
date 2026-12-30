/**
 * buyTool: one object an agent can hold. It searches, quotes and starts an
 * order, then hands the approval link to the person through `sendLink`. It never
 * approves, never pays, and never invents a price: every amount it returns came
 * from the merchant's own page by code.
 */
import { CommerceClient, type ClientOptions, type Delivery, type OrderView, type QuoteView } from './client.ts';

export interface ApprovalLink {
  readonly orderId: string;
  readonly url: string;
  readonly merchant: string;
  readonly title: string;
  readonly total: { readonly amount: string; readonly currency: string };
}

export interface BuyToolOptions extends ClientOptions {
  /** Send the approval link to the person. Chat text here can never approve a purchase. */
  readonly sendLink: (link: ApprovalLink) => Promise<void> | void;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
}

export interface BuyRequest {
  readonly itemId: string;
  readonly delivery: Delivery;
  readonly quantity?: number;
  readonly mode?: 'handoff' | 'browser';
  /** Required: the person this purchase is for, as the developer's own reference. */
  readonly userRef: string;
  /** A ceiling the caller sets. The API also enforces the developer's caps. */
  readonly maxSpend: { readonly amount: string; readonly currency: string };
  /** Reuse this for retries of the same purchase; never for a different one. */
  readonly idempotencyKey: string;
  /** The checkout run a pending quote named, to keep reading that same run. */
  readonly runId?: string;
}

export function buyTool(options: BuyToolOptions) {
  const client = new CommerceClient(options);

  return {
    search(
      query: string,
      searchOptions: {
        category?: string;
        limit?: number;
        userRef?: string;
        city?: string;
        address?: string;
        country?: string;
        state?: string;
        area?: string;
        merchant?: string;
      } = {},
    ) {
      return client.search(query, searchOptions);
    },

    item(id: string) {
      return client.item(id);
    },

    quote(itemId: string, delivery: Delivery, quoteOptions: { quantity?: number; mode?: 'handoff' | 'browser'; userRef?: string; runId?: string } = {}) {
      return client.quote(itemId, delivery, quoteOptions);
    },

    /** Create the order and send the link. Returns the order as the API reports it. */
    async buy(request: BuyRequest): Promise<OrderView> {
      const quote: QuoteView = await client.quote(request.itemId, request.delivery, {
        quantity: request.quantity ?? 1,
        mode: request.mode ?? 'handoff',
        userRef: request.userRef,
        ...(request.runId ? { runId: request.runId } : {}),
      });
      if (quote.pending === true) {
        throw new Error(quote.next_step ?? 'the store is still preparing this checkout; quote again with the same item and delivery (or its run_id)');
      }
      const order = await client.createOrder({
        quoteId: quote.quote_id,
        mode: request.mode ?? 'handoff',
        idempotencyKey: request.idempotencyKey,
        maxSpend: request.maxSpend,
        userRef: request.userRef,
      });
      if (order.approval_url) {
        await options.sendLink({
          orderId: order.order_id,
          url: order.approval_url,
          merchant: order.merchant,
          title: order.title,
          total: order.total,
        });
        return order;
      }
      // Jumia and Konga are paid by the person on the store's own page: the cart
      // is filled in their session and the cart link is what they open.
      if (order.merchant === 'jumia' || order.merchant === 'konga') {
        const placed = await client.placeOrder(order.order_id, request.userRef);
        const cartUrl = placed.cart_url ?? undefined;
        if (cartUrl !== undefined) {
          await options.sendLink({
            orderId: order.order_id,
            url: cartUrl,
            merchant: order.merchant,
            title: order.title,
            total: order.total,
          });
        }
        const { cart_url: _cart, ...placedRest } = placed;
        return { ...order, ...placedRest, ...(cartUrl === undefined ? {} : { cart_url: cartUrl }) };
      }
      throw new Error('the API did not return an approval link');
    },

    status(orderId: string) {
      return client.order(orderId);
    },

    cancel(orderId: string) {
      return client.cancel(orderId);
    },

    /** Poll until a status is reached or the caller's window closes. Read-only. */
    async waitFor(orderId: string, statuses: readonly string[], options: { pollMs?: number; timeoutMs?: number } = {}): Promise<OrderView> {
      const pollMs = options.pollMs ?? 2_000;
      const deadline = Date.now() + (options.timeoutMs ?? 90_000);
      for (;;) {
        const order = await client.order(orderId);
        if (statuses.includes(order.status)) return order;
        if (Date.now() > deadline) return order;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
  };
}

export { CommerceClient, ApiError } from './client.ts';
export type { ClientOptions, Delivery, Money, OrderView, QuoteView, SearchItem } from './client.ts';
