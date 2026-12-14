/**
 * The two chain reads a stock buy needs: how much USDC the router may already
 * spend, and whether a submitted transaction actually succeeded.
 *
 * Plain JSON-RPC over fetch, the same way the Python side reads Base Sepolia, so
 * no Ethereum client library enters this package for four calls.
 */
import { CommerceError } from '../core/errors.ts';

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
/** Circle's USDC on Base Sepolia: the test network has its own contract. */
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const USDC_DECIMALS = 6;

const CHAIN_ID: Record<'mainnet' | 'sepolia', 8453 | 84532> = { mainnet: 8453, sepolia: 84532 };

/** Base Sepolia's id, so a test transfer signs on the network it names. */
export function baseChainId(network: 'mainnet' | 'sepolia'): 8453 | 84532 {
  return CHAIN_ID[network];
}

/** The USDC a network's transfers call, which is not the same contract on both. */
export function baseUsdc(network: 'mainnet' | 'sepolia'): string {
  return network === 'mainnet' ? BASE_USDC : BASE_SEPOLIA_USDC;
}

const RPC: Record<'mainnet' | 'sepolia', string> = {
  mainnet: 'https://mainnet.base.org',
  sepolia: 'https://sepolia.base.org',
};

/** The Base RPC a network is read from, so a test wallet is read where it lives. */
export function baseRpc(network: 'mainnet' | 'sepolia'): string {
  return RPC[network];
}

const EXPLORER: Record<'mainnet' | 'sepolia', string> = {
  mainnet: 'https://basescan.org',
  sepolia: 'https://sepolia.basescan.org',
};

export interface ChainReader {
  allowance(owner: string, spender: string): Promise<bigint>;
  status(hash: string): Promise<'success' | 'reverted' | 'pending'>;
}

function pad(word: string): string {
  return word.replace(/^0x/, '').toLowerCase().padStart(64, '0');
}

/** approve(spender, amount) for an ERC-20 with six decimals. */
export function approveCallData(spender: string, amount: bigint): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(spender)) throw new CommerceError('invalid_input', 'a spender address is required');
  if (amount <= 0n) throw new CommerceError('invalid_input', 'an approval needs a positive amount');
  return `0x095ea7b3${pad(spender)}${amount.toString(16).padStart(64, '0')}`;
}

export function basescanTx(network: 'mainnet' | 'sepolia', hash: string): string {
  return `${EXPLORER[network]}/tx/${hash}`;
}

export class BaseChain implements ChainReader {
  readonly #network: 'mainnet' | 'sepolia';
  readonly #fetch: typeof fetch;

  constructor(network: 'mainnet' | 'sepolia', fetchImpl: typeof fetch = fetch) {
    this.#network = network;
    this.#fetch = fetchImpl;
  }

  async allowance(owner: string, spender: string): Promise<bigint> {
    const data = `0xdd62ed3e${pad(owner)}${pad(spender)}`;
    const result = await this.#rpc<string>('eth_call', [{ to: BASE_USDC, data }, 'latest']);
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(result)) {
      throw new CommerceError('store_unavailable', 'the USDC allowance read returned an unexpected value');
    }
    return result === '0x' ? 0n : BigInt(result);
  }

  async status(hash: string): Promise<'success' | 'reverted' | 'pending'> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new CommerceError('invalid_input', 'a transaction hash is required');
    const receipt = await this.#rpc<{ status?: string } | null>('eth_getTransactionReceipt', [hash]);
    if (!receipt) return 'pending';
    return receipt.status === '0x1' ? 'success' : 'reverted';
  }

  async #rpc<T>(method: string, params: unknown[]): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(RPC[this.#network], {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new CommerceError('store_unavailable', 'the Base RPC is unreachable; no transaction was sent');
    }
    const body = (await response.json().catch(() => null)) as { result?: T; error?: { message?: string } } | null;
    if (!response.ok || !body || body.error) {
      throw new CommerceError('store_unavailable', `the Base RPC refused ${method}: ${body?.error?.message ?? response.status}`);
    }
    return body.result as T;
  }
}
