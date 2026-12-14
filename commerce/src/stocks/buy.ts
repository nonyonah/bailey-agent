/**
 * One stock buy: check the rules, price it, sign it, record what happened.
 *
 * Two networks behind one function. On `mainnet` the buy is a real swap from the
 * agent's Privy wallet and the hash is a Base transaction. On `sepolia` the same
 * path runs with a mock adapter: nothing is signed, a fake balance is written to
 * the database, and the id says `mock` so no answer can pass it off as a fill.
 *
 * Every outcome is written before it is returned, refusals included, because the
 * question a person actually asks later is "why didn't it buy?".
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney, moneyFromUnits, type Money } from '../core/money.ts';
import type { Store, StockAttempt } from '../core/store.ts';
import { BASE_CHAIN_ID, type StockToken } from './api.ts';
import { BASE_USDC, approveCallData, basescanTx, type ChainReader } from './chain.ts';
import type { StockDex } from './dex.ts';
import { FREQUENCIES, assertStockBuy, type StockRules, type StockNetwork } from './limits.ts';
import { userWallet, type StockWallet } from './walletstore.ts';

export interface StockSigner {
  /** The deployment's own wallet, used only to ask a venue what a token costs. */
  address(): Promise<string>;
  /** A person's own wallet, created once and reused by its key. */
  walletFor(idempotencyKey: string): Promise<StockWallet>;
  send(call: { to: string; data: string; value: string; chainId: number }, walletId: string): Promise<{ hash: string }>;
  /**
   * One transfer, in the shape the script builds itself: an ERC-20 move or a plain
   * value move, never arbitrary calldata. This is the only way money leaves a
   * person's wallet except a tokenized-stock swap.
   */
  transfer(call: { chainId: 8453 | 84532; asset: 'usdc' | 'native'; to: string; amountUnits: string }, walletId: string): Promise<{ hash: string }>;
}

export interface StockBuyDeps {
  readonly store: Store;
  readonly rules: StockRules;
  readonly dex: StockDex;
  readonly chain: ChainReader;
  readonly signer?: StockSigner | null;
  readonly now?: () => number;
}

export interface StockBuyInput {
  readonly userRefHash: string;
  readonly token: StockToken;
  readonly usdcAmount: Money;
  readonly planId?: string | null;
}

export interface StockBuyResult {
  readonly id: string;
  readonly symbol: string;
  readonly network: StockNetwork;
  /** Which rail filled it, so a client feeding both never has to remember which it asked. */
  readonly chain: 'base';
  readonly spent: string;
  readonly received: string;
  readonly txHash: string;
  readonly explorerUrl: string | null;
  readonly mock: boolean;
}

/** Token amounts are whole atomic units, so a fraction is formatted from a bigint. */
export function formatAtomic(amount: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

export function nextRunAfter(frequency: 'daily' | 'weekly', from: number): number {
  return from + FREQUENCIES[frequency] * 1000;
}

export async function buyStock(deps: StockBuyDeps, input: StockBuyInput): Promise<StockBuyResult> {
  const now = deps.now?.() ?? Date.now();
  const { store, rules } = deps;
  const { token } = input;
  const record = async (
    outcome: 'bought' | 'refused' | 'failed',
    reason: string,
    extra: { txHash?: string | null; tokensAtomic?: string | null } = {},
  ): Promise<StockAttempt> =>
    store.recordStockAttempt({
      userRefHash: input.userRefHash,
      planId: input.planId ?? null,
      symbol: token.symbol,
      usdcUnits: input.usdcAmount.units,
      network: rules.network,
      outcome,
      reason,
      txHash: extra.txHash ?? null,
      tokensAtomic: extra.tokensAtomic ?? null,
      now,
    });

  try {
    assertStockBuy({
      symbol: token.symbol,
      amount: input.usdcAmount,
      // moneyFromUnits refuses zero, and "nothing spent yet" is the normal case here.
      spentThisWeek: { currency: 'USD', units: await store.stockSpentSince(input.userRefHash, now - FREQUENCIES.weekly * 1000) },
      rules,
    });
  } catch (error) {
    const failure = error instanceof CommerceError
      ? error
      : new CommerceError('internal', (error as Error)?.message || 'the buy was refused');
    await record('refused', failure.message);
    throw failure;
  }

  if (rules.network === 'sepolia') {
    // The mock keeps the shape of a real fill at a stated price: one token per USDC.
    // USD carries cents, so a dollar is a hundred units and the scale is decimals + 2.
    const tokensAtomic = BigInt(input.usdcAmount.units) * 10n ** BigInt(token.decimals) / 100n;
    if (tokensAtomic <= 0n) {
      await record('refused', 'the amount is too small to buy a whole atomic unit of this token');
      throw new CommerceError('invalid_input', 'that amount is too small to buy any of this token');
    }
    const attempt = await record('bought', 'mock buy on Base Sepolia at 1 token per USDC; no transaction was sent', {
      txHash: null,
      tokensAtomic: tokensAtomic.toString(),
    });
    await store.addStockPosition(input.userRefHash, token.symbol, tokensAtomic.toString(), now);
    return {
      id: `mock_${attempt.id.split('_')[1] ?? attempt.id}`,
      symbol: token.symbol,
      network: 'sepolia',
      chain: 'base',
      spent: formatMoney(input.usdcAmount),
      received: formatAtomic(tokensAtomic, token.decimals),
      txHash: attempt.id,
      explorerUrl: null,
      mock: true,
    };
  }

  if (!deps.signer) {
    await record('failed', 'no signing key is configured, so nothing could be sent');
    throw new CommerceError('rail_unavailable', 'stock trading is not configured with a signing key');
  }

  // The person's own wallet does the buying: the quote is built for it and it is
  // the only wallet that signs.
  let wallet: StockWallet;
  try {
    wallet = await userWallet({ store, signer: deps.signer, chain: 'base', userRefHash: input.userRefHash, now });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('rail_unavailable', 'your Base wallet could not be created');
    await record('failed', failure.message);
    throw failure;
  }
  const taker = wallet.address;
  let plan;
  try {
    plan = await deps.dex.quote({
      tokenOut: token.address,
      // USD carries two decimals and USDC six, so one buy is a factor of ten thousand.
      amountInUnits: BigInt(input.usdcAmount.units) * 10_000n,
      taker,
      slippageBps: rules.slippageBps,
    });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('store_unavailable', 'the swap could not be priced');
    await record('failed', failure.message);
    throw failure;
  }

  let swapHash: string;
  try {
    if (plan.approvalTarget) {
      const allowance = await deps.chain.allowance(taker, plan.approvalTarget);
      if (allowance < plan.amountInUnits) {
        await deps.signer.send(
          {
            to: BASE_USDC,
            data: approveCallData(plan.approvalTarget, plan.amountInUnits),
            value: '0x0',
            chainId: BASE_CHAIN_ID,
          },
          wallet.walletId,
        );
      }
    }
    const sent = await deps.signer.send({ ...plan.call, chainId: BASE_CHAIN_ID }, wallet.walletId);
    swapHash = sent.hash;
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('payment_failed', 'the swap was not sent');
    await record('failed', failure.message);
    throw failure;
  }

  const outcome = await deps.chain.status(swapHash);
  if (outcome === 'reverted') {
    await record('failed', 'the swap reverted on chain; nothing was bought', { txHash: swapHash });
    throw new CommerceError('payment_failed', 'the swap reverted on chain; nothing was bought', { tx_hash: swapHash });
  }

  const attempt = await record('bought', `swapped on Base through ${plan.source}`, {
    txHash: swapHash,
    tokensAtomic: plan.amountOutUnits.toString(),
  });
  await store.addStockPosition(input.userRefHash, token.symbol, plan.amountOutUnits.toString(), now);
  return {
    id: attempt.id,
    symbol: token.symbol,
    network: 'mainnet',
    chain: 'base',
    spent: formatMoney(input.usdcAmount),
    received: formatAtomic(plan.amountOutUnits, token.decimals),
    txHash: swapHash,
    explorerUrl: basescanTx('mainnet', swapHash),
    mock: false,
  };
}
