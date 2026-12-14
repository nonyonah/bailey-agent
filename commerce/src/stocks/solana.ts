/**
 * The two Solana reads a buy needs: whether a signature landed, and what it
 * actually moved. Plain JSON-RPC over fetch, like the Base reader beside it, so
 * no Solana client library is needed for two calls.
 *
 * "What it moved" is read from the transaction's own token balances rather than
 * from the quote that preceded it: a quote says what should arrive, and only the
 * chain says what did.
 */
import { CommerceError } from '../core/errors.ts';

export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** Jupiter's aggregator program, the only thing a signed stock swap may call. */
export const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';

/**
 * Where a signature can be watched. Solscan indexes mainnet only, so a devnet
 * transfer points at Solana's own explorer with the cluster named, which is the
 * one place it will actually show up.
 */
export function solscanTx(signature: string, cluster: 'mainnet' | 'devnet' = 'mainnet'): string {
  return cluster === 'mainnet'
    ? `https://solscan.io/tx/${signature}`
    : `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

export interface SolanaOutcome {
  /** `pending` covers a signature the cluster has not confirmed yet, which is not a failure. */
  readonly status: 'success' | 'failed' | 'pending';
  /** What the buyer actually received, read from the transaction's balances. */
  readonly tokensAtomic: bigint | null;
  readonly error: string | null;
}

export interface SolanaReader {
  outcome(signature: string, mint: string, owner: string): Promise<SolanaOutcome>;
}

interface RpcTokenBalance {
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

interface RpcTransaction {
  meta?: {
    err?: unknown;
    preTokenBalances?: RpcTokenBalance[];
    postTokenBalances?: RpcTokenBalance[];
  } | null;
}

function balanceOf(rows: readonly RpcTokenBalance[] | undefined, mint: string, owner: string): bigint | null {
  let total: bigint | null = null;
  for (const row of rows ?? []) {
    if (row.mint !== mint || row.owner !== owner) continue;
    const raw = row.uiTokenAmount?.amount;
    if (typeof raw !== 'string' || !/^\d{1,30}$/.test(raw)) continue;
    total = (total ?? 0n) + BigInt(raw);
  }
  return total;
}

export class SolanaCluster implements SolanaReader {
  readonly #url: string;
  readonly #fetch: typeof fetch;

  constructor(options: { url?: string; fetchImpl?: typeof fetch } = {}) {
    this.#url = String(options.url ?? DEFAULT_RPC).trim() || DEFAULT_RPC;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async outcome(signature: string, mint: string, owner: string): Promise<SolanaOutcome> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{40,100}$/.test(signature)) {
      throw new CommerceError('invalid_input', 'a Solana signature is required');
    }
    const status = await this.#rpc<{ value?: Array<{ confirmationStatus?: string; err?: unknown } | null> }>(
      'getSignatureStatuses',
      [[signature], { searchTransactionHistory: true }],
    );
    const first = status.value?.[0] ?? null;
    if (first === null) return { status: 'pending', tokensAtomic: null, error: null };
    if (first.err !== null && first.err !== undefined) {
      return { status: 'failed', tokensAtomic: null, error: JSON.stringify(first.err) };
    }
    if (first.confirmationStatus !== 'confirmed' && first.confirmationStatus !== 'finalized') {
      return { status: 'pending', tokensAtomic: null, error: null };
    }
    const tx = await this.#rpc<RpcTransaction>('getTransaction', [
      signature,
      { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' },
    ]);
    if (!tx) return { status: 'success', tokensAtomic: null, error: null };
    if (tx.meta?.err !== null && tx.meta?.err !== undefined) {
      return { status: 'failed', tokensAtomic: null, error: JSON.stringify(tx.meta.err) };
    }
    const before = balanceOf(tx.meta?.preTokenBalances, mint, owner) ?? 0n;
    const after = balanceOf(tx.meta?.postTokenBalances, mint, owner);
    return { status: 'success', tokensAtomic: after === null ? null : after - before, error: null };
  }

  async #rpc<T>(method: string, params: unknown[]): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new CommerceError('store_unavailable', 'the Solana cluster is unreachable');
    }
    if (!response.ok) {
      throw new CommerceError('store_unavailable', `the Solana cluster answered HTTP ${response.status}`);
    }
    const body = (await response.json().catch(() => ({}))) as { result?: T; error?: { message?: string } };
    if (body.error) throw new CommerceError('store_unavailable', body.error.message ?? 'the Solana cluster refused the call');
    return body.result as T;
  }
}
