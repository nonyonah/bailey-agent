/**
 * The naira-per-dollar rate, read from the market.
 *
 * The rate moves every day, so it is not a constant: it is read from CoinGecko's
 * USDC/NGN pair, cached for a few minutes, and falls back to the last rate read
 * (then to COMMERCE_NGN_PER_USD, then 1,600) when the market cannot be reached.
 * The cap check, the card limit and the two-shelf search all read this one rate,
 * so they never disagree with each other.
 */
import { ngnPerUsd as pinnedFromEnv } from './limits.ts';

export interface FxStatus {
  /** The rate conversions are using right now. */
  readonly rate: number;
  /** Where it came from: the market just now, the last market read, or the pinned fallback. */
  readonly source: 'market' | 'last' | 'fallback' | 'fixed';
  /** When the market last answered, or null if it never has. */
  readonly at: string | null;
  readonly age_seconds: number | null;
  /** Why the last market read failed, when it did. */
  readonly error: string | null;
}

export interface FxRate {
  /** Naira per dollar right now, from the market when it can be read. */
  ngnPerUsd(): Promise<number>;
  /** The last rate read, or the fallback before the first read. */
  last(): number;
  /** What the rate is and where it came from, for an operator reading health. */
  status?(): FxStatus;
}

export interface MarketRateOptions {
  /** Reads the market's naira price for a dollar; throws when it cannot. */
  readonly read: () => Promise<number>;
  /** Used before the first read and whenever the market cannot be read. */
  readonly fallback: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
/** A sanity band: a rate outside it is a broken feed, not a market move. */
const LOWEST = 100;
const HIGHEST = 100_000;

export class MarketRate implements FxRate {
  readonly #options: MarketRateOptions;
  #value: { rate: number; at: number } | null = null;
  #reading: Promise<number> | null = null;
  #failure: { at: number; message: string } | null = null;

  constructor(options: MarketRateOptions) {
    if (!Number.isFinite(options.fallback) || options.fallback <= 0) {
      throw new Error('a positive fallback naira-per-dollar rate is required');
    }
    this.#options = options;
  }

  get #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  async ngnPerUsd(): Promise<number> {
    if (this.#value !== null && this.#now - this.#value.at < (this.#options.ttlMs ?? DEFAULT_TTL_MS)) {
      return this.#value.rate;
    }
    // One read at a time: a burst of orders should not hammer the feed.
    if (this.#reading === null) {
      this.#reading = this.#read().finally(() => {
        this.#reading = null;
      });
    }
    return this.#reading;
  }

  async #read(): Promise<number> {
    try {
      const rate = await this.#options.read();
      if (Number.isFinite(rate) && rate >= LOWEST && rate <= HIGHEST) {
        this.#value = { rate, at: this.#now };
        this.#failure = null;
        return rate;
      }
      this.#failure = { at: this.#now, message: `the market stated an implausible rate (${rate})` };
    } catch (error) {
      // The market could not be read; the last rate stands.
      this.#failure = { at: this.#now, message: error instanceof Error ? error.message : 'the market could not be read' };
    }
    return this.#value?.rate ?? this.#options.fallback;
  }

  last(): number {
    return this.#value?.rate ?? this.#options.fallback;
  }

  status(): FxStatus {
    const now = this.#now;
    const ttl = this.#options.ttlMs ?? DEFAULT_TTL_MS;
    const fresh = this.#value !== null && now - this.#value.at < ttl;
    return {
      rate: this.last(),
      source: this.#value === null ? 'fallback' : fresh ? 'market' : 'last',
      at: this.#value === null ? null : new Date(this.#value.at).toISOString(),
      age_seconds: this.#value === null ? null : Math.max(0, Math.round((now - this.#value.at) / 1000)),
      error: this.#failure?.message ?? null,
    };
  }
}

/** A rate that does not move, for tests and for a deployment that pins one. */
export class FixedRate implements FxRate {
  readonly #rate: number;

  constructor(rate: number) {
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('a positive naira-per-dollar rate is required');
    this.#rate = rate;
  }

  async ngnPerUsd(): Promise<number> {
    return this.#rate;
  }

  last(): number {
    return this.#rate;
  }

  status(): FxStatus {
    return { rate: this.#rate, source: 'fixed', at: null, age_seconds: null, error: null };
  }
}

/** How long a market rate is kept before it is read again. */
export function fxTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.COMMERCE_FX_TTL_SECONDS ?? 300);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TTL_MS;
  return Math.min(Math.max(seconds, 30), 86_400) * 1000;
}

/** The rate a deployment pins, used as the fallback before the market answers. */
export function pinnedRate(env: NodeJS.ProcessEnv = process.env): number {
  return pinnedFromEnv(env);
}
