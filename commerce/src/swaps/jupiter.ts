/**
 * Solana swaps through Jupiter's public aggregator.
 *
 * Nothing here signs. The service builds a quote and an unsigned transaction; the
 * person's wallet signs it on their own device, so a stolen key on this box can
 * produce a quote and cannot move a token.
 */
import { CommerceError } from '../core/errors.ts';

const QUOTE_URL = 'https://lite-api.jup.ag/swap/v1/quote';
const SWAP_URL = 'https://lite-api.jup.ag/swap/v1/swap';

export const SOL = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/** Only these can be swapped: a typo in a paste must not become an unknown token. */
export const SWAP_MINTS: Record<string, { symbol: string; decimals: number }> = {
  [SOL]: { symbol: 'SOL', decimals: 9 },
  [USDC]: { symbol: 'USDC', decimals: 6 },
  [USDT]: { symbol: 'USDT', decimals: 6 },
};

export type SwapQuote = {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps: number;
  routes: string[];
  raw: Record<string, unknown>;
};

export type PreparedSwap = {
  swapTransaction: string;
  lastValidBlockHeight: number;
  prioritizationFeeLamports?: number;
};

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function checkWallet(wallet: string): string {
  if (!ADDRESS.test(String(wallet ?? '').trim())) {
    throw new CommerceError('invalid_input', 'a Solana wallet address is required to build the swap');
  }
  return String(wallet).trim();
}

export function checkMints(inputMint: string, outputMint: string) {
  if (!SWAP_MINTS[inputMint] || !SWAP_MINTS[outputMint]) {
    throw new CommerceError('invalid_input',
      `only ${Object.values(SWAP_MINTS).map((mint) => mint.symbol).join(', ')} can be swapped right now`);
  }
  if (inputMint === outputMint) throw new CommerceError('invalid_input', 'input and output are the same token');
}

export function toBaseUnits(amount: string, mint: string): string {
  const decimals = SWAP_MINTS[mint]?.decimals;
  if (decimals === undefined) throw new CommerceError('invalid_input', 'unknown mint');
  const text = String(amount ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new CommerceError('invalid_input', 'amount must be decimal text');
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > decimals) throw new CommerceError('invalid_input', `that is more precision than ${SWAP_MINTS[mint]!.symbol} has`);
  const units = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (units <= 0n) throw new CommerceError('invalid_input', 'amount must be above zero');
  return units.toString();
}

export class JupiterSwaps {
  readonly #fetch: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.#fetch = fetchImpl;
  }

  async quote(inputMint: string, outputMint: string, amount: string, slippageBps = 50): Promise<SwapQuote> {
    checkMints(inputMint, outputMint);
    const units = toBaseUnits(amount, inputMint);
    const bps = Math.max(10, Math.min(Number(slippageBps) || 50, 300));
    const url = `${QUOTE_URL}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${units}&slippageBps=${bps}&restrictIntermediateTokens=true`;
    const response = await this.#fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new CommerceError('merchant_unsupported', `Jupiter could not quote that swap (HTTP ${response.status})`);
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (!data.outAmount) throw new CommerceError('merchant_unsupported', 'Jupiter returned no route for that pair');
    const routes = Array.isArray(data.routePlan)
      ? [...new Set((data.routePlan as Array<{ swapInfo?: { label?: string } }>)
          .map((step) => step.swapInfo?.label ?? '').filter(Boolean))]
      : [];
    return {
      inputMint, outputMint,
      inAmount: String(data.inAmount ?? units),
      outAmount: String(data.outAmount),
      otherAmountThreshold: String(data.otherAmountThreshold ?? ''),
      priceImpactPct: String(data.priceImpactPct ?? '0'),
      slippageBps: bps,
      routes,
      raw: data,
    };
  }

  /** The unsigned transaction, for the person's own wallet to sign. */
  async prepare(quote: SwapQuote, wallet: string): Promise<PreparedSwap> {
    checkWallet(wallet);
    const response = await this.#fetch(SWAP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote.raw,
        userPublicKey: wallet,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
      }),
    });
    if (!response.ok) {
      throw new CommerceError('merchant_unsupported', `Jupiter could not build that swap (HTTP ${response.status})`);
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (!data.swapTransaction) throw new CommerceError('merchant_unsupported', 'Jupiter returned no transaction');
    return {
      swapTransaction: String(data.swapTransaction),
      lastValidBlockHeight: Number(data.lastValidBlockHeight ?? 0),
      prioritizationFeeLamports: Number((data.prioritizationFeeLamports as number) ?? 0) || undefined,
    };
  }
}

export function fromSymbol(symbol: string): string | null {
  const entry = Object.entries(SWAP_MINTS).find(([, mint]) => mint.symbol === String(symbol).toUpperCase());
  return entry ? entry[0] : null;
}

export function formatUnits(units: string, mint: string): string {
  const decimals = SWAP_MINTS[mint]?.decimals ?? 0;
  const value = Number(units) / 10 ** decimals;
  return value.toFixed(Math.min(decimals, 6)).replace(/\.?0+$/, '');
}
