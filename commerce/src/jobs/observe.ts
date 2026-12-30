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
import { paymentWatchUrl, readPaymentPage } from '../payments/pagewatch.ts';

export interface ObservedAdvance {
  readonly order: StoredOrder;
  readonly observed: ObservedOrder;
  readonly advanced: readonly string[];
}

/**
 * How often a page is worth reading again, by where the order stands. A page the
 * person was just handed to pay on (a payment checkout or a handed-off booking)
 * is read every 15 seconds: they are paying now, and the order should settle
 * while they watch it.
 */
export function observationIntervalMs(status: string, statusUrl?: string | null, handedOff = false): number | null {
  if (status === 'awaiting_user' && (paymentWatchUrl(statusUrl) || handedOff)) return 15_000;
  if (status === 'awaiting_user') return 30 * 60_000;   // the person may still be paying
  if (status === 'paid' || status === 'placed') return 60 * 60_000;
  return null;                                          // shipped or terminal: nothing to watch
}

export async function observeBrowserOrder(input: {
  store: Store;
  provider?: BrowserProvider;
  developerId: string;
  order: StoredOrder;
  now?: number;
  readPayment?: typeof readPaymentPage;
}): Promise<ObservedAdvance> {
  const at = input.now ?? Date.now();
  if (!input.order.statusUrl) {
    throw new Error('this order has no status page to read');
  }
  const observed = paymentWatchUrl(input.order.statusUrl)
    ? await paymentObserved(input.order.statusUrl, input.readPayment)
    : await pageObserved(input);
  let current = input.order;
  const advanced: string[] = [];
  if (observed.unsuccessful && current.status === 'awaiting_user') {
    current = await input.store.recordEvent(input.developerId, current.id, { type: 'failed', actor: 'merchant' }, { now: at, reason: 'the store’s own page says the payment did not go through' });
    advanced.push('failed');
  }
  if ((observed.paid || observed.shipped || observed.delivered) && current.status === 'awaiting_user') {
    current = await input.store.recordEvent(input.developerId, current.id, { type: 'payment_confirmed', actor: 'merchant' }, { now: at });
    advanced.push('paid');
  }
  // A booking the store already numbered is placed once its payment page says
  // paid: the number was the store's, and the money is what was outstanding.
  if ((observed.placed || observed.shipped || observed.delivered || (observed.paid && current.merchantOrderRef !== null)) && current.status === 'paid') {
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

async function paymentObserved(url: string, readPayment: typeof readPaymentPage = readPaymentPage): Promise<ObservedOrder> {
  const read = await readPayment(url);
  return {
    paid: read.verdict === 'paid',
    placed: false,
    shipped: false,
    delivered: false,
    unsuccessful: read.verdict === 'failed',
    tracking: null,
    carrier: null,
    evidence: read.evidence,
  };
}

async function pageObserved(input: {
  provider?: BrowserProvider;
  order: { statusUrl: string | null; userRefHash: string; city: string; device: 'desktop' | 'mobile' };
}): Promise<ObservedOrder> {
  if (!input.provider || !input.order.statusUrl) {
    throw new Error('this order has no browser to read its page with');
  }
  const { observed } = await observeOrderPage({
    provider: input.provider,
    url: input.order.statusUrl,
    userId: input.order.userRefHash,
    city: input.order.city,
    device: input.order.device,
  });
  return observed;
}
