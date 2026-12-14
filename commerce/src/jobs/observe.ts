/**
 * One look at a person-paid order.
 *
 * The route that a worker calls and the worker's own schedule both come here, so
 * the two cannot disagree about what the store's page means. Nothing here decides
 * *when* to look: that is the scheduler's question.
 */
import type { Store } from '../core/store.ts';
import type { StoredOrder } from '../core/store.ts';
import type { BrowserProvider } from '../browser/session.ts';
import { observeOrderPage, type ObservedOrder } from '../merchants/browser/order-status.ts';

export interface ObservedAdvance {
  readonly order: StoredOrder;
  readonly observed: ObservedOrder;
  readonly advanced: readonly string[];
}

/** How often a page is worth reading again, by where the order stands. */
export function observationIntervalMs(status: string): number | null {
  if (status === 'awaiting_user') return 30 * 60_000;   // the person may still be paying
  if (status === 'paid' || status === 'placed') return 60 * 60_000;
  return null;                                          // shipped or terminal: nothing to watch
}

export async function observeBrowserOrder(input: {
  store: Store;
  provider: BrowserProvider;
  developerId: string;
  order: StoredOrder;
  now?: number;
}): Promise<ObservedAdvance> {
  const at = input.now ?? Date.now();
  if (!input.order.statusUrl) {
    throw new Error('this order has no status page to read');
  }
  const { observed } = await observeOrderPage({
    provider: input.provider,
    url: input.order.statusUrl,
    userId: input.order.userRefHash,
    city: input.order.city,
    device: input.order.device,
  });
  let current = input.order;
  const advanced: string[] = [];
  if ((observed.paid || observed.shipped || observed.delivered) && current.status === 'awaiting_user') {
    current = await input.store.recordEvent(input.developerId, current.id, { type: 'payment_confirmed', actor: 'merchant' }, { now: at });
    advanced.push('paid');
  }
  if ((observed.placed || observed.shipped || observed.delivered) && current.status === 'paid') {
    current = await input.store.recordEvent(input.developerId, current.id, { type: 'merchant_confirmed', actor: 'merchant' }, { now: at });
    advanced.push('placed');
  }
  if ((observed.shipped || observed.delivered) && current.status === 'placed') {
    current = await input.store.recordEvent(input.developerId, current.id, { type: 'shipment_confirmed', actor: 'merchant' }, {
      now: at,
      ...(observed.tracking ? { receipt: observed.tracking } : {}),
    });
    advanced.push('shipped');
  }
  await input.store.markOrderObserved(current.id, at);
  return { order: current, observed, advanced };
}
