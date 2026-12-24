/**
 * A small job queue for slow, browser-backed merchant work.
 *
 * One browser run at a time per merchant, and a bounded number overall, so a
 * store that takes forty seconds cannot starve the API for every other store.
 * A job that overruns its window is refused with `store_unavailable`; it may
 * still be finishing in the browser, which is why callers treat that as unknown,
 * never as success.
 */
import { CommerceError } from '../core/errors.ts';

export interface MerchantQueueOptions {
  /** Jobs running across every merchant at once. Defaults to 2. */
  readonly concurrency?: number;
  /** How long one job may run. Defaults to 60 seconds. */
  readonly timeoutMs?: number;
  /**
   * How long one job may run for a named merchant, when its own work is slower
   * than the default. opencommerce is one HTTP call with a 110-second budget on
   * Agentcard's side, so it is given longer than a browser run.
   */
  readonly timeouts?: Readonly<Record<string, number>>;
}

export class MerchantQueue {
  readonly #concurrency: number;
  readonly #timeoutMs: number;
  readonly #timeouts: Readonly<Record<string, number>>;
  readonly #tails = new Map<string, Promise<unknown>>();
  #active = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(options: MerchantQueueOptions = {}) {
    this.#concurrency = Math.max(1, options.concurrency ?? 2);
    this.#timeoutMs = Math.max(1, options.timeoutMs ?? 60_000);
    this.#timeouts = options.timeouts ?? {};
  }

  get active(): number {
    return this.#active;
  }

  async run<T>(merchant: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(merchant) ?? Promise.resolve();
    const timeoutMs = Math.max(1, this.#timeouts[merchant] ?? this.#timeoutMs);
    // FIFO per merchant, so two runs of one store never share a cart.
    const job = previous.then(async () => {
      await this.#acquire();
      try {
        return await this.#withTimeout(work, timeoutMs);
      } finally {
        this.#release();
      }
    });
    this.#tails.set(merchant, job.then(
      () => undefined,
      () => undefined,
    ));
    return job as Promise<T>;
  }

  async #acquire(): Promise<void> {
    if (this.#active < this.#concurrency) {
      this.#active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#active += 1;
  }

  #release(): void {
    this.#active = Math.max(0, this.#active - 1);
    this.#waiting.shift()?.();
  }

  async #withTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CommerceError('store_unavailable', 'the merchant did not answer in time; treat the outcome as unknown')),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
