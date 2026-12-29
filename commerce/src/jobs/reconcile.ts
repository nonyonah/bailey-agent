/**
 * Moving an order on, in one place.
 *
 * The API's observe route and the background worker both ask the merchant what it
 * sees and then take the same steps through the state machine. Keeping that in one
 * function is why a worker run and a caller's poll can never disagree about what an
 * order became.
 *
 * Only a merchant confirms placement, and only after a rail confirmed payment. What
 * a merchant says is read by code through its adapter; nothing here invents a status.
 */
import type { AdapterRegistry, MerchantContext } from '../core/merchant.ts';
import type { Store, StoredOrder } from '../core/store.ts';
import type { OrderStatus } from '../core/order.ts';
import type { Source } from '../core/events.ts';
import type { Money } from '../core/money.ts';
import type { MerchantQueue } from './queue.ts';

export interface ReconcileOptions {
  readonly store: Store;
  readonly registry: AdapterRegistry;
  readonly userSalt: string;
  readonly queue?: MerchantQueue;
  readonly now?: () => number;
  /** Called once per status the order actually took, so a caller can notify. */
  readonly onUpdate?: (order: StoredOrder) => void;
}

export type ReconcileResult =
  /** The merchant stated something and the order moved. */
  | { readonly kind: 'advanced'; readonly order: StoredOrder; readonly evidence: string | null }
  /** The merchant stated nothing new; the order stands where it was. */
  | { readonly kind: 'unchanged'; readonly order: StoredOrder }
  /** The merchant shows no order at all yet. */
  | { readonly kind: 'nothing' }
  /** The merchant is asking for a different total than the person approved. */
  | { readonly kind: 'mismatch'; readonly order: StoredOrder; readonly observed: Money };

/**
 * Takes one look at the merchant and steps the order through whatever that look
 * supports. Only an approved order is observed: there is nothing to settle for a
 * purchase nobody agreed to.
 */
export async function reconcileOrder(
  options: ReconcileOptions,
  developerId: string,
  orderId: string,
  context: MerchantContext,
  source: Source,
): Promise<ReconcileResult> {
  const at = options.now?.() ?? Date.now();
  const order = await options.store.order(developerId, orderId);
  // An order with no approval page of ours is still read once it has been handed
  // to the store: the store's own account page is the witness to the payment.
  if (!order.approval && order.merchantOrderRef === null) return { kind: 'unchanged', order };

  const adapter = options.registry.get(order.merchant);
  const call = () =>
    adapter.getStatus(
      { merchantOrderId: order.id, ...(order.receipt ? { url: order.receipt } : {}) },
      context,
    );
  const observed = options.queue ? await options.queue.run(order.merchant, call) : await call();
  if (!observed) return { kind: 'nothing' };

  if (observed.observedTotal && observed.observedTotal.units !== order.total.units) {
    return { kind: 'mismatch', order, observed: observed.observedTotal };
  }

  const steps: Array<{
    from: OrderStatus[];
    type: 'payment_confirmed' | 'merchant_confirmed' | 'shipment_confirmed' | 'failed';
    actor: 'rail' | 'merchant';
    usage?: 'paid' | 'placed' | 'failed';
  }> = [];
  if (observed.status === 'failed') {
    steps.push({ from: ['awaiting_user', 'paid'], type: 'failed', actor: 'rail', usage: 'failed' });
  } else {
    steps.push({ from: ['awaiting_user'], type: 'payment_confirmed', actor: 'rail', usage: 'paid' });
    steps.push({ from: ['paid'], type: 'merchant_confirmed', actor: 'merchant', usage: 'placed' });
    if (observed.status === 'shipped') steps.push({ from: ['placed'], type: 'shipment_confirmed', actor: 'merchant' });
  }

  let current = order;
  for (const step of steps) {
    if (!step.from.includes(current.status)) continue;
    current = await options.store.recordEvent(developerId, orderId, { type: step.type, actor: step.actor }, {
      now: at,
      ...(step.type === 'merchant_confirmed' && observed.receipt ? { receipt: observed.receipt } : {}),
      ...(step.type === 'failed' ? { reason: observed.detail ?? 'the merchant reported the order failed' } : {}),
    });
    if (step.usage) {
      await options.store.recordUsage(
        {
          developerId,
          source,
          userRefHash: current.userRefHash,
          type: step.usage,
          merchant: current.merchant,
          orderId,
          amount: current.total,
        },
        options.userSalt,
      );
    }
    options.onUpdate?.(current);
  }
  return current.status === order.status
    ? { kind: 'unchanged', order: current }
    : { kind: 'advanced', order: current, evidence: observed.detail ?? null };
}
