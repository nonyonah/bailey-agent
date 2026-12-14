/**
 * What a person's stock wallet holds, and the transfers it can make.
 *
 * Balances are read straight from each chain's RPC, the same way the stock
 * readers beside this file do: plain JSON-RPC over fetch, no client library.
 * A chain that does not answer says so instead of reporting a zero, because a
 * zero and an unreachable RPC mean very different things to someone deciding
 * whether to fund a wallet.
 *
 * A transfer is built here as data and signed by the fixed script that holds the
 * key, exactly as a buy is. The script re-checks every field it is given, so a
 * bug on this side cannot turn it into a general-purpose signer.
 */
import { CommerceError } from '../core/errors.ts';
import { BASE_USDC, baseChainId, baseRpc, baseUsdc } from './chain.ts';
import { SOLANA_USDC_MINT } from './solana.ts';
import { buildSolTransfer } from '../swaps/transfer.ts';
import { SOLANA_USDC, buildUsdcTransfer, usdcUnits } from '../swaps/spl.ts';

export type StockChain = 'base' | 'solana';
export type SendAsset = 'usdc' | 'native';

/** The public RPC each chain is read from. Overridable per deployment. */
const DEFAULT_BASE_RPC = 'https://mainnet.base.org';
const DEFAULT_SOLANA_RPC = 'https://api.mainnet-beta.solana.com';
const SOLANA_DEVNET_RPC = 'https://api.devnet.solana.com';
/** Circle's USDC on Solana devnet, so a test wallet's stablecoin is readable too. */
const SOLANA_DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

/** Which network a balance is read on: the one the deployment transacts on. */
export type ReadNetwork = 'mainnet' | 'sepolia' | 'devnet';

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DECIMAL = /^(0|[1-9]\d{0,11})(?:\.(\d{1,18}))?$/;

export const NATIVE: Record<StockChain, { symbol: string; decimals: number }> = {
  base: { symbol: 'ETH', decimals: 18 },
  solana: { symbol: 'SOL', decimals: 9 },
};

/**
 * What one transfer may move, in the asset's own units. These are ceilings on a
 * model-initiated send, not on what a wallet can hold: an agent that can be
 * talked into a transfer should not be able to empty an account in one line.
 */
export const SEND_CAP = {
  usdc: 25_000_000n,
  native: { base: 50_000_000_000_000_000n, solana: 50_000_000n } as Record<StockChain, bigint>,
} as const;

/** What one transfer may move, per asset. A person's own limits replace these. */
export interface SendCaps {
  readonly usdc: bigint;
  readonly base: bigint;
  readonly solana: bigint;
}

export const DEFAULT_SEND_CAPS: SendCaps = {
  usdc: SEND_CAP.usdc,
  base: SEND_CAP.native.base,
  solana: SEND_CAP.native.solana,
};

export interface WalletBalance {
  readonly chain: StockChain;
  readonly address: string;
  readonly native_symbol: string;
  /** Native gas token held, as decimal text; null when the chain did not answer. */
  readonly native: string | null;
  /** USDC held, as decimal text; null when the chain did not answer. */
  readonly usdc: string | null;
  /** The network this was read on: a test deployment's wallet sits on Sepolia. */
  readonly read_on: ReadNetwork;
  readonly error: string | null;
}

/** Exact decimal text from integer units, trimmed of trailing zeros. */
export function unitString(value: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

/** Decimal text into integer units, refusing anything a page or model invented. */
export function parseUnits(value: string, decimals: number): bigint {
  if (typeof value !== 'string' || !DECIMAL.test(value)) {
    throw new CommerceError('invalid_input', 'the amount must be plain decimal text');
  }
  const [, whole = '', fraction = ''] = DECIMAL.exec(value) ?? [];
  if (fraction.length > decimals) {
    throw new CommerceError('invalid_input', `that amount carries more than ${decimals} decimal places`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  if (units <= 0n) throw new CommerceError('invalid_input', 'the amount must be more than zero');
  return units;
}

function padded(value: string): string {
  return value.replace(/^0x/, '').toLowerCase().padStart(64, '0');
}

export function usdcTransferData(to: string, units: bigint): string {
  if (!EVM_ADDRESS.test(to)) throw new CommerceError('invalid_input', 'a Base address is required');
  if (units <= 0n) throw new CommerceError('invalid_input', 'a transfer needs a positive amount');
  return `0xa9059cbb${padded(to)}${units.toString(16).padStart(64, '0')}`;
}

interface RpcOptions {
  readonly baseRpc?: string;
  readonly solanaRpc?: string;
  readonly fetchImpl?: typeof fetch;
  /** Read a test wallet where it lives instead of on mainnet. */
  readonly network?: ReadNetwork;
}

async function rpc(url: string, body: unknown, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function hexUnits(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) {
    throw new Error('the chain returned an unreadable quantity');
  }
  return BigInt(value);
}

/** One chain's read. Never throws: a failed read is part of the answer. */
export async function readBaseBalance(address: string, options: RpcOptions = {}): Promise<WalletBalance> {
  const fetchImpl = options.fetchImpl ?? fetch;
  // Sepolia is where a test deployment's wallet actually sits; reading it on
  // mainnet would answer zero for a wallet that is funded on the test network.
  const network: 'mainnet' | 'sepolia' = options.network === 'sepolia' ? 'sepolia' : 'mainnet';
  const url = options.baseRpc ?? (network === 'sepolia' ? baseRpc('sepolia') : DEFAULT_BASE_RPC);
  const usdcContract = network === 'sepolia' ? baseUsdc('sepolia') : BASE_USDC;
  const empty = { chain: 'base' as const, address, native_symbol: NATIVE.base.symbol, read_on: network };
  if (!EVM_ADDRESS.test(address)) {
    return { ...empty, native: null, usdc: null, error: 'that is not a Base address' };
  }
  try {
    const [nativeBody, usdcBody] = await Promise.all([
      rpc(url, { jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }, fetchImpl) as Promise<{ result?: unknown }>,
      rpc(url, {
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_call',
        params: [{ to: usdcContract, data: `0x70a08231${padded(address)}` }, 'latest'],
      }, fetchImpl) as Promise<{ result?: unknown }>,
    ]);
    return {
      ...empty,
      native: unitString(hexUnits(nativeBody.result), NATIVE.base.decimals),
      usdc: unitString(hexUnits(usdcBody.result ?? '0x0'), 6),
      error: null,
    };
  } catch (error) {
    return { ...empty, native: null, usdc: null, error: (error as Error).message || 'the Base RPC did not answer' };
  }
}

interface ParsedTokenAmount {
  amount?: string;
}

interface TokenAccount {
  account?: { data?: { parsed?: { info?: { tokenAmount?: ParsedTokenAmount } } } };
}

export async function readSolanaBalance(address: string, options: RpcOptions = {}): Promise<WalletBalance> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const network: 'mainnet' | 'devnet' = options.network === 'devnet' ? 'devnet' : 'mainnet';
  const url = options.solanaRpc ?? (network === 'devnet' ? SOLANA_DEVNET_RPC : DEFAULT_SOLANA_RPC);
  const usdcMint = network === 'devnet' ? SOLANA_DEVNET_USDC : SOLANA_USDC_MINT;
  const empty = { chain: 'solana' as const, address, native_symbol: NATIVE.solana.symbol, read_on: network };
  if (!SOLANA_ADDRESS.test(address)) {
    return { ...empty, native: null, usdc: null, error: 'that is not a Solana address' };
  }
  try {
    const [nativeBody, tokenBody] = await Promise.all([
      rpc(url, { jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address] }, fetchImpl) as Promise<{ result?: { value?: unknown } }>,
      rpc(url, {
        jsonrpc: '2.0',
        id: 2,
        method: 'getTokenAccountsByOwner',
        params: [address, { mint: usdcMint }, { encoding: 'jsonParsed' }],
      }, fetchImpl) as Promise<{ result?: { value?: TokenAccount[] } }>,
    ]);
    const lamports = nativeBody.result?.value;
    if (typeof lamports !== 'number' || !Number.isSafeInteger(lamports)) {
      throw new Error('the Solana RPC returned an unreadable balance');
    }
    let usdc = 0n;
    for (const row of tokenBody.result?.value ?? []) {
      const raw = row.account?.data?.parsed?.info?.tokenAmount?.amount;
      if (typeof raw === 'string' && /^\d{1,30}$/.test(raw)) usdc += BigInt(raw);
    }
    return {
      ...empty,
      native: unitString(BigInt(lamports), NATIVE.solana.decimals),
      usdc: unitString(usdc, 6),
      error: null,
    };
  } catch (error) {
    return { ...empty, native: null, usdc: null, error: (error as Error).message || 'the Solana RPC did not answer' };
  }
}

/** Shape checks that do not need a chain read, used before a mock or live send. */
export function validateSend(
  input: { chain: StockChain; asset: SendAsset; to: string; amount: string },
  caps: SendCaps = DEFAULT_SEND_CAPS,
): void {
  if (input.chain === 'base') {
    if (!EVM_ADDRESS.test(input.to)) throw new CommerceError('invalid_input', 'that is not a Base address');
    const units = parseUnits(input.amount, input.asset === 'usdc' ? 6 : NATIVE.base.decimals);
    const cap = input.asset === 'usdc' ? caps.usdc : caps.base;
    if (units > cap) {
      const symbol = input.asset === 'usdc' ? 'USDC' : NATIVE.base.symbol;
      const decimals = input.asset === 'usdc' ? 6 : NATIVE.base.decimals;
      throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(cap, decimals)} ${symbol}; ${input.amount} was asked for`);
    }
    return;
  }
  if (input.asset !== 'native') {
    throw new CommerceError('invalid_input', 'USDC on Solana needs a token account for the recipient first; send SOL, or send USDC on Base');
  }
  if (!SOLANA_ADDRESS.test(input.to)) throw new CommerceError('invalid_input', 'that is not a Solana address');
  const lamports = parseUnits(input.amount, NATIVE.solana.decimals);
  if (lamports > caps.solana) {
    throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(caps.solana, 9)} SOL; ${input.amount} was asked for`);
  }
}

export interface BaseTransferPlan {
  /** What the call targets: the USDC contract, or the recipient for native. */
  readonly to: string;
  /** Who the money reaches, which the signer script builds calldata from. */
  readonly recipient: string;
  readonly data: string;
  readonly value: string;
  readonly chain_id: 8453 | 84532;
  /** The amount as integer units, which is what the script moves. */
  readonly amount_units: string;
  readonly amount: string;
  readonly asset: SendAsset;
  readonly symbol: string;
  readonly cap: string;
}

/** A USDC or ETH transfer on Base, as the fixed signer script expects it. */
export function planBaseTransfer(
  input: { asset: SendAsset; to: string; amount: string },
  caps: SendCaps = DEFAULT_SEND_CAPS,
  network: 'mainnet' | 'sepolia' = 'mainnet',
): BaseTransferPlan {
  if (!EVM_ADDRESS.test(input.to)) throw new CommerceError('invalid_input', 'that is not a Base address');
  const chainId = baseChainId(network);
  if (input.asset === 'usdc') {
    const units = parseUnits(input.amount, 6);
    if (units > caps.usdc) {
      throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(caps.usdc, 6)} USDC; ${input.amount} was asked for`);
    }
    return {
      to: baseUsdc(network),
      recipient: input.to,
      data: usdcTransferData(input.to, units),
      value: '0x0',
      chain_id: chainId,
      amount_units: units.toString(),
      amount: unitString(units, 6),
      asset: 'usdc',
      symbol: 'USDC',
      cap: unitString(caps.usdc, 6),
    };
  }
  const units = parseUnits(input.amount, NATIVE.base.decimals);
  if (units > caps.base) {
    throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(caps.base, 18)} ETH; ${input.amount} was asked for`);
  }
  return {
    to: input.to,
    recipient: input.to,
    data: '0x',
    value: `0x${units.toString(16)}`,
    chain_id: chainId,
    amount_units: units.toString(),
    amount: unitString(units, NATIVE.base.decimals),
    asset: 'native',
    symbol: NATIVE.base.symbol,
    cap: unitString(caps.base, 18),
  };
}

export interface SolanaUsdcTransferPlan {
  /** Base64 legacy transaction: an idempotent account create at most, then one TransferChecked. */
  readonly transaction: string;
  readonly amount_units: string;
  readonly amount: string;
  readonly to: string;
  readonly destination_ata: string;
  readonly created_destination: boolean;
  readonly symbol: string;
  readonly cap: string;
}

export interface SolanaTransferPlan {
  /** Base64 legacy transaction: one System transfer, signature slot zeroed. */
  readonly transaction: string;
  readonly lamports: bigint;
  readonly amount: string;
  readonly to: string;
  readonly symbol: string;
  readonly cap: string;
}

/**
 * A SOL transfer. USDC travels as its own plan below, because a stablecoin on
 * Solana lives in a token account the recipient may not have yet.
 */
export function planSolanaTransfer(
  input: { asset: SendAsset; from: string; to: string; amount: string; blockhash: string },
  caps: SendCaps = DEFAULT_SEND_CAPS,
): SolanaTransferPlan {
  if (input.asset !== 'native') {
    throw new CommerceError(
      'invalid_input',
      'USDC on Solana needs a token account for the recipient first; send SOL, or send USDC on Base',
    );
  }
  if (!SOLANA_ADDRESS.test(input.to)) throw new CommerceError('invalid_input', 'that is not a Solana address');
  const lamports = parseUnits(input.amount, NATIVE.solana.decimals);
  if (lamports > caps.solana) {
    throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(caps.solana, 9)} SOL; ${input.amount} was asked for`);
  }
  return {
    transaction: buildSolTransfer({ from: input.from, to: input.to, lamports, blockhash: input.blockhash }),
    lamports,
    amount: unitString(lamports, NATIVE.solana.decimals),
    to: input.to,
    symbol: NATIVE.solana.symbol,
    cap: unitString(caps.solana, 9),
  };
}

/**
 * A USDC transfer on Solana. The token account belongs to the recipient, not to
 * their wallet address, so both accounts are derived here and the create rides
 * along only when the recipient has none yet: an idempotent create is a no-op if
 * they do, which makes the two cases one transaction either way.
 */
export function planSolanaUsdcTransfer(
  input: {
    from: string;
    to: string;
    amount: string;
    cluster: 'mainnet' | 'devnet';
    blockhash: string;
    createDestination: boolean;
  },
  caps: SendCaps = DEFAULT_SEND_CAPS,
): SolanaUsdcTransferPlan {
  if (!SOLANA_ADDRESS.test(input.to)) throw new CommerceError('invalid_input', 'that is not a Solana address');
  const units = usdcUnits(input.amount);
  if (units > caps.usdc) {
    throw new CommerceError('spend_cap', `one transfer moves at most ${unitString(caps.usdc, 6)} USDC; ${input.amount} was asked for`);
  }
  const plan = buildUsdcTransfer({
    from: input.from,
    to: input.to,
    mint: SOLANA_USDC[input.cluster],
    amount: input.amount,
    blockhash: input.blockhash,
    createDestination: input.createDestination,
  });
  return {
    transaction: plan.transaction,
    amount_units: plan.amount_units,
    amount: plan.amount,
    to: input.to,
    destination_ata: plan.destination_ata,
    created_destination: plan.created_destination,
    symbol: plan.symbol,
    cap: unitString(caps.usdc, 6),
  };
}
