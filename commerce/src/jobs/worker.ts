/**
 * The worker that makes orders move without anyone poking them.
 *
 * Each tick does three things, in this order: ask the processor what became of the
 * transfer a person was given, ask the merchant what it sees for orders already paid,
 * and send the webhooks that are due. One order that throws never stops the tick —
 * its failure is counted and the next tick tries again.
 *
 * The merchant look goes through the same function the API's observe route uses, so a
 * worker run and a caller's poll can never disagree about what an order became.
 */
import type { AdapterRegistry, MerchantContext } from '../core/merchant.ts';
import { EXPIRED_ORDER_REASON, type Store, type StoredOrder } from '../core/store.ts';
import { orderUpdatedPayload, type WebhookSender } from '../api/webhooks.ts';
import type { PayoutRail, ProcessorRail } from '../payments/rails.ts';
import { processorRail } from '../payments/rails.ts';
import type { MerchantQueue } from './queue.ts';
import { reconcileOrder } from './reconcile.ts';
import { runDuePlans, type DcaDeps, type DcaReport } from './dca.ts';
import { observeBrowserOrder } from './observe.ts';
import { runCheckoutsSmoke, type CheckoutsSmokeDeps, type CheckoutsSmokeReport } from './smoke.ts';
import { paymentWatchUrl } from '../payments/pagewatch.ts';
import type { BrowserProvider } from '../browser/session.ts';

export interface WorkerOptions {
  readonly store: Store;
  readonly registry: AdapterRegistry;
  /** Salt for hashing user_ref values into events. */
  readonly userSalt: string;
  readonly queue?: MerchantQueue;
  readonly webhooks?: WebhookSender;
  /** Which rail settles an order, by rail id. Defaults to the processors. */
  readonly rail?: (id: 'paystack' | 'flutterwave') => ProcessorRail | null;
  /** The rail that sends a merchant payout, when the operator configured one. */
  readonly payout?: PayoutRail | null;
  readonly batch?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  /** Called after each tick, for an operator log. */
  readonly onTick?: (report: TickReport) => void;
  /**
   * Tokenized-stock DCA. Absent when the operator turned stocks off, so the tick
   * costs nothing and no plan is read.
   */
  readonly stocks?: DcaDeps;
  /** Called after each tick's stock pass, for an operator log. */
  readonly onStocks?: (report: DcaReport) => void;
  /**
   * Orders a person placed in a store still carry a page the store publishes. If
   * no browser is configured, nothing is read: no page can be watched without one.
   */
  readonly browser?: BrowserProvider;
  /** Called after each tick's observation pass, for an operator log. */
  readonly onObserve?: (report: ObserveReport) => void;
  /** The daily must-pass checkout smoke. Absent when the operator turned it off. */
  readonly smoke?: WorkerSmokeOptions;
}

export interface WorkerSmokeOptions {
  readonly deps: CheckoutsSmokeDeps;
  /** How often the smoke runs; default one day. */
  readonly intervalMs?: number;
  /** How often the worker checks whether the smoke is due; default one minute. */
  readonly checkMs?: number;
  readonly onReport?: (report: CheckoutsSmokeReport) => void;
}

export interface ObserveReport {
  /** Pages read this tick. */
  readonly looked: number;
  /** Orders whose own page moved a step. */
  readonly advanced: number;
  /** Pages that threw, and are retried next tick. */
  readonly failed: number;
}

export interface TickReport {
  /** Payments the rail confirmed or refused. */
  readonly settled: number;
  /** Steps a merchant's own words supported. */
  readonly advanced: number;
  /** Webhook deliveries attempted. */
  readonly delivered: number;
  /** Orders whose look threw; nothing moved for them. */
  readonly failed: number;
  /** Orders advanced by the store's own page. */
  readonly observed: number;
  /** Unpaid orders that waited too long and were ended, releasing their holds. */
  readonly expired: number;
}

export class Worker {
  readonly #options: WorkerOptions;
  #smokeBusy = false;

  constructor(options: WorkerOptions) {
    this.#options = options;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async #notify(order: StoredOrder): Promise<void> {
    const developer = await this.#options.store.developerById(order.developerId);
    if (!developer.webhookUrl) return;
    await this.#options.store.enqueueDelivery(order.id, order.status, developer.webhookUrl, orderUpdatedPayload(order), this.#now());
  }

  /** The context a run needs to look at a merchant on this order's behalf. */
  #context(order: StoredOrder): MerchantContext {
    return { userId: order.userRefHash, city: order.city, device: order.device };
  }

  async #record(order: StoredOrder, type: 'payment_confirmed' | 'failed', usage: 'paid' | 'failed', receipt?: string, reason?: string): Promise<StoredOrder> {
    const at = this.#now();
    const next = await this.#options.store.recordEvent(order.developerId, order.id, { type, actor: 'rail' }, {
      now: at,
      ...(receipt === undefined ? {} : { receipt }),
      ...(reason === undefined ? {} : { reason }),
    });
    await this.#options.store.recordUsage(
      {
        developerId: order.developerId,
        // The worker acts for the developer, not on the person's surface.
        source: 'rest',
        userRefHash: next.userRefHash,
        type: usage,
        merchant: next.merchant,
        orderId: next.id,
        amount: next.total,
      },
      this.#options.userSalt,
    );
    await this.#notify(next);
    return next;
  }

  async tick(): Promise<TickReport> {
    const batch = Math.max(1, this.#options.batch ?? 20);
    let settled = 0;
    let advanced = 0;
    let failed = 0;

    const expired = await this.#expire(batch);

    for (const order of await this.#options.store.ordersToReconcile(batch)) {
      try {
        // A merchant payout the rail has not settled yet is verified with the
        // rail: only its own verdict marks the order paid or failed.
        if (order.status === 'awaiting_user' && order.payout && order.payout.status === 'pending') {
          const rail = this.#options.payout;
          if (!rail) continue;
          const payout = order.payout;
          // A claim with no processor id is reconciled by the reference it was
          // sent with, when the rail can look it up; only the rail's own verdict
          // marks the order paid or failed, never a timeout.
          const outcome = payout.id !== null
            ? await rail.status(payout.id)
            : (typeof rail.statusByReference === 'function' ? await rail.statusByReference(payout.reference) : 'unknown');
          if (outcome === 'paid') {
            await this.#options.store.recordPayout(order.developerId, order.id, { ...payout, status: 'paid', updatedAt: this.#now() });
            await this.#record(order, 'payment_confirmed', 'paid', `transfer:${payout.id ?? payout.reference}`);
            settled += 1;
          } else if (outcome === 'failed') {
            await this.#options.store.recordPayout(order.developerId, order.id, { ...payout, status: 'failed', updatedAt: this.#now() });
            await this.#record(order, 'failed', 'failed', undefined, 'the payout rail refused the transfer; nothing was paid');
            settled += 1;
          }
          continue;
        }

        if (order.status === 'awaiting_user' && order.payment && order.payment.rail !== 'bank_transfer') {
          const rail = (this.#options.rail ?? processorRail)(order.payment.rail);
          if (!rail) continue;
          const outcome = await rail.watch(order.payment.reference, order.payment.amount);
          // Pending and unknown both mean nothing moved: only the processor's own
          // verdicts advance an order, and a stranger's status is not a verdict.
          if (outcome === 'paid') {
            await this.#record(order, 'payment_confirmed', 'paid');
            settled += 1;
          } else if (outcome === 'failed') {
            await this.#record(order, 'failed', 'failed', undefined, 'the payment rail reported the payment did not go through');
            settled += 1;
          }
          continue;
        }

        const result = await reconcileOrder(
          {
            store: this.#options.store,
            registry: this.#options.registry,
            userSalt: this.#options.userSalt,
            ...(this.#options.queue ? { queue: this.#options.queue } : {}),
            now: () => this.#now(),
            onUpdate: (next) => this.#notify(next),
          },
          order.developerId,
          order.id,
          this.#context(order),
          'rest',
        );
        if (result.kind === 'advanced') advanced += 1;
      } catch {
        // A store that is slow, down or confusing is retried next tick, untouched.
        failed += 1;
      }
    }

    const observed = await this.#observe(batch);

    // Stock plans run last: a slow aggregator must never delay a payment reconcile.
    if (this.#options.stocks) {
      try {
        const stockReport = await runDuePlans(this.#options.stocks, batch);
        this.#options.onStocks?.(stockReport);
      } catch {
        // A plan run that throws is retried next tick; the orders above already moved.
        this.#options.onStocks?.({ due: 0, bought: 0, refused: 0, failed: 1, skipped: 0 });
      }
    }

    const attempts = this.#options.webhooks ? await this.#options.webhooks.deliverDue(batch) : [];
    const report: TickReport = { settled, advanced, delivered: attempts.length, failed, observed, expired };
    this.#options.onTick?.(report);
    return report;
  }

  /**
   * Ends orders waiting on a person who never paid: a hold nothing will settle
   * only locks the person out of their own cap. The order is failed and its hold
   * released; a fresh quote is the way back.
   */
  async #expire(batch: number): Promise<number> {
    const at = this.#now();
    let ended = 0;
    for (const due of await this.#options.store.ordersToExpire({ now: at, limit: batch })) {
      try {
        const order = await this.#options.store.order(due.developerId, due.orderId);
        if (order.status !== 'awaiting_user') continue;
        const next = await this.#options.store.recordEvent(order.developerId, order.id, { type: 'failed', actor: 'system' }, { now: at, reason: EXPIRED_ORDER_REASON });
        await this.#notify(next);
        ended += 1;
      } catch {
        // An order that moved on between the read and the write is left alone.
      }
    }
    return ended;
  }

  /**
   * Reads the store's own page for orders the store still lists, and advances them
   * by what it says. The page is the only honest source once a person has paid by
   * transfer outside our rails, so this pass is the one that gets them moving.
   */
  async #observe(batch: number): Promise<number> {
    const provider = this.#options.browser;
    const at = this.#now();
    let looked = 0;
    let advanced = 0;
    let failed = 0;
    for (const due of await this.#options.store.ordersToObserve({ now: at, limit: batch })) {
      try {
        const order = await this.#options.store.order(due.developerId, due.orderId);
        if (!provider && !paymentWatchUrl(order.statusUrl)) continue;
        const result = await observeBrowserOrder({
          store: this.#options.store,
          ...(provider ? { provider } : {}),
          developerId: due.developerId,
          order,
          now: at,
        });
        looked += 1;
        if (result.advanced.length > 0) {
          advanced += 1;
          await this.#notify(result.order);
        }
      } catch {
        // A page that is slow, gone or confusing is read again next tick.
        failed += 1;
      }
    }
    this.#options.onObserve?.({ looked, advanced, failed });
    return advanced;
  }

  /**
   * Runs the must-pass checkout smoke when a day has passed since the last run.
   * The last run is kept in the store, so a restart does not run it again before
   * it is due. Returns null when it is not due or another run is still going.
   */
  async runSmokeIfDue(): Promise<CheckoutsSmokeReport | null> {
    const smoke = this.#options.smoke;
    if (!smoke || this.#smokeBusy) return null;
    const now = this.#now();
    // A store that cannot say when the last run was skips this check instead of
    // running the smoke again on every interval.
    const last = await this.#options.store.checkoutsSmoke();
    const interval = Math.max(60_000, smoke.intervalMs ?? 24 * 60 * 60_000);
    if (last !== null && now - last.at < interval) return null;
    this.#smokeBusy = true;
    let report: CheckoutsSmokeReport;
    try {
      report = await runCheckoutsSmoke(smoke.deps);
    } catch (error) {
      report = {
        at: now,
        ok: false,
        flows: [],
        error: `the smoke could not run: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      this.#smokeBusy = false;
    }
    await this.#options.store.rememberCheckoutsSmoke(report, now).catch(() => undefined);
    smoke.onReport?.(report);
    return report;
  }

  /**
   * Runs a tick now and then every `intervalMs`. A tick that is still running is
   * skipped rather than queued, so a slow store cannot pile work up.
   */
  start(): () => void {
    let busy = false;
    const run = () => {
      if (busy) return;
      busy = true;
      void this.tick().finally(() => {
        busy = false;
      });
    };
    run();
    const timer = setInterval(run, Math.max(1_000, this.#options.intervalMs ?? 30_000));
    // The worker never holds the process open on its own.
    timer.unref?.();
    let smokeTimer: ReturnType<typeof setInterval> | null = null;
    const smoke = this.#options.smoke;
    if (smoke) {
      // The smoke runs beside the tick, never inside it: a slow store or a slow
      // cinema must not hold up a payment reconcile.
      const check = () => {
        void this.runSmokeIfDue().catch(() => undefined);
      };
      check();
      smokeTimer = setInterval(check, Math.max(1_000, smoke.checkMs ?? 60_000));
      smokeTimer.unref?.();
    }
    return () => {
      clearInterval(timer);
      if (smokeTimer !== null) clearInterval(smokeTimer);
    };
  }
}
