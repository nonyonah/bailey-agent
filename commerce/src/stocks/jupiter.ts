/**
 * The Solana execution leg: a quote from Jupiter, then the transaction that
 * would fill it. One fetch each, so no Solana client library enters this package
 * to build a route that Jupiter already builds.
 *
 * Jupiter routes tokenized stocks exactly like any other token, which is what
 * lets Bailey buy an equity on Solana without a bespoke market maker. The public
 * endpoint answers without a key; a key switches to the paid host, which routes
 * better and does not share the IP limit.
 */
import { CommerceError } from '../core/errors.ts';

const LITE = 'https://lite-api.jup.ag';
const PRO = 'https://api.jup.ag';

export interface JupiterQuote {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  /** The least the swap may return after slippage. */
  readonly minimumOut: bigint;
  readonly priceImpactPct: number;
  readonly route: readonly string[];
  /** Handed straight back to `/swap`, so nothing is re-derived between the two calls. */
  readonly raw: unknown;
}

export interface JupiterSwap {
  /** The transaction, base64, already built for the signer's address. */
  readonly transaction: string;
  readonly lastValidBlockHeight: number | null;
}

export interface QuoteRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountUnits: bigint;
  readonly slippageBps: number;
}

interface QuoteBody {
  inputMint?: string;
  outputMint?: string;
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  priceImpactPct?: string | number;
  routePlan?: Array<{ swapInfo?: { label?: string } }>;
  error?: string;
  errorCode?: string;
}

function isMint(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function amount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d{1,30}$/.test(value)) return null;
  return BigInt(value);
}

export class Jupiter {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;

  constructor(options: { baseUrl?: string; apiKey?: string | null; fetchImpl?: typeof fetch } = {}) {
    this.#key = String(options.apiKey ?? '').trim();
    this.#base = options.baseUrl ?? (this.#key === '' ? LITE : PRO);
    this.#fetch = options.fetchImpl ?? fetch;
  }

  /** What a swap would return right now, or a refusal that says why not. */
  async quote(request: QuoteRequest): Promise<JupiterQuote> {
    if (!isMint(request.inputMint) || !isMint(request.outputMint)) {
      throw new CommerceError('invalid_input', 'a quote needs two Solana mint addresses');
    }
    if (request.amountUnits <= 0n) throw new CommerceError('invalid_input', 'a quote needs a positive amount');
    const url = new URL(`${this.#base}/swap/v1/quote`);
    url.searchParams.set('inputMint', request.inputMint);
    url.searchParams.set('outputMint', request.outputMint);
    url.searchParams.set('amount', request.amountUnits.toString());
    url.searchParams.set('slippageBps', String(request.slippageBps));
    // One hop keeps a small buy out of a route that pays three venues to fill it.
    url.searchParams.set('restrictIntermediateTokens', 'true');
    const body = await this.#call<QuoteBody>(url, { method: 'GET' });
    const inAmount = amount(body.inAmount);
    const outAmount = amount(body.outAmount);
    if (body.error !== undefined || !inAmount || !outAmount) {
      throw new CommerceError('rail_unavailable', body.error ?? 'Jupiter found no route to that token right now');
    }
    const impact = typeof body.priceImpactPct === 'number' ? body.priceImpactPct : Number(body.priceImpactPct ?? 0);
    return {
      inputMint: body.inputMint ?? request.inputMint,
      outputMint: body.outputMint ?? request.outputMint,
      inAmount,
      outAmount,
      minimumOut: amount(body.otherAmountThreshold) ?? outAmount,
      priceImpactPct: Number.isFinite(impact) ? impact : 0,
      route: (body.routePlan ?? []).map((hop) => String(hop.swapInfo?.label ?? 'route')),
      raw: body,
    };
  }

  /** The unsigned transaction for a quote, built for the address that will sign it. */
  async swap(quote: JupiterQuote, taker: string): Promise<JupiterSwap> {
    if (!isMint(taker)) throw new CommerceError('invalid_input', 'a Solana wallet address is required to build the swap');
    const url = new URL(`${this.#base}/swap/v1/swap`);
    const body = await this.#call<{ swapTransaction?: string; lastValidBlockHeight?: number; error?: string }>(url, {
      method: 'POST',
      body: JSON.stringify({
        quoteResponse: quote.raw,
        userPublicKey: taker,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        // The transaction is signed and sent at once, so the freshest block height is the right one.
        dynamicSlippage: false,
      }),
    });
    if (typeof body.swapTransaction !== 'string' || body.swapTransaction === '') {
      throw new CommerceError('rail_unavailable', body.error ?? 'Jupiter did not return a transaction');
    }
    return {
      transaction: body.swapTransaction,
      lastValidBlockHeight: typeof body.lastValidBlockHeight === 'number' ? body.lastValidBlockHeight : null,
    };
  }

  async #call<T>(url: URL, init: { method: 'GET' | 'POST'; body?: string }): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'Bailey-commerce/0.1' };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (this.#key !== '') headers['x-api-key'] = this.#key;
    let response: Response;
    try {
      response = await this.#fetch(url, { ...init, headers, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new CommerceError('rail_unavailable', 'Jupiter is unreachable, so no swap could be built');
    }
    if (response.status === 429) {
      throw new CommerceError('rate_limited', 'Jupiter rate-limited this deployment; nothing was bought', { status: 429 });
    }
    if (!response.ok) {
      throw new CommerceError('rail_unavailable', `Jupiter answered HTTP ${response.status}`);
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new CommerceError('rail_unavailable', 'Jupiter returned invalid JSON');
    }
  }
}
