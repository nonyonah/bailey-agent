/**
 * One stock buy on Solana: check the rules, check the pool, quote it, sign it,
 * then record what the chain says actually arrived.
 *
 * The order matters. The spend caps are the same code the Base path uses, so a
 * plan cannot spend more here than there. The liquidity gate is new and specific
 * to this rail: tokenized stocks trade in pools that range from millions to a
 * few thousand dollars, and a buy that moves the price is a bad buy even when it
 * is inside the caps. CoinGecko supplies the depth and Jupiter supplies the
 * route, so neither the price nor the fill comes from the venue being judged.
 *
 * On `sepolia` the same path runs with a mock adapter, exactly as the Base path
 * does: nothing is signed, a fake balance is written, and the id says `mock` so
 * no answer can pass it off as a fill.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney, type Money } from '../core/money.ts';
import { userWallet, type StockWallet } from './walletstore.ts';
import type { Store, StockAttempt } from '../core/store.ts';
import type { StockToken } from './api.ts';
import { formatAtomic } from './buy.ts';
import type { CoinGeckoStocks, SolanaStock } from './coingecko.ts';
import { Jupiter } from './jupiter.ts';
import { FREQUENCIES, assertStockBuy, type StockRules } from './limits.ts';
import { SOLANA_USDC_MINT, solscanTx, type SolanaReader } from './solana.ts';

/** No buy is allowed into a mint whose pools hold less than this. */
export const MIN_RESERVE_USD = 10_000;
/** The floor an operator's own setting cannot go under. */
export const RESERVE_FLOOR_USD = 5_000;
/** A single buy may move no more than this share of the pools it trades against. */
export const MAX_SHARE_OF_POOL = 0.01;
/** Price impact a buy may carry, and the ceiling an operator cannot raise. */
export const MAX_IMPACT_PCT = 1;
export const IMPACT_CEILING_PCT = 2;

export interface SolanaSigner {
  /** The deployment's own wallet, used only to ask a venue what a token costs. */
  address(): Promise<string>;
  /** A person's own wallet, created once and reused by its key. */
  walletFor(idempotencyKey: string): Promise<StockWallet>;
  /**
   * Sign and send one Jupiter transaction from one person's wallet. The mints are
   * passed so a signer can refuse anything that is not the swap it was asked to make.
   */
  sendTransaction(
    transaction: string,
    expected: { inputMint: string; outputMint: string },
    walletId: string,
  ): Promise<{ signature: string }>;
  /**
   * Sign and send one SOL transfer from one person's wallet. The recipient and
   * the amount travel with the request so the signer can check the transaction
   * pays that address and nothing else.
   */
  sendTransfer(
    transaction: string,
    expected: { to: string; lamports: bigint },
    walletId: string,
    options?: { cluster?: 'mainnet' | 'devnet' },
  ): Promise<{ signature: string }>;
  /**
   * Sign and send one SPL token transfer, USDC. Both token accounts and the amount
   * travel with the request so the signer can rebuild them and refuse a transaction
   * that pays anybody else.
   */
  sendUsdc(
    transaction: string,
    expected: { to: string; mint: string; sourceAta: string; destinationAta: string; amountUnits: bigint },
    walletId: string,
    options?: { cluster?: 'mainnet' | 'devnet' },
  ): Promise<{ signature: string }>;
}

export interface LiquidityGate {
  readonly minReserveUsd: number;
  readonly maxImpactPct: number;
}

export interface SolanaBuyDeps {
  readonly store: Store;
  readonly rules: StockRules;
  readonly stocks: CoinGeckoStocks;
  readonly jupiter: Jupiter;
  readonly cluster: SolanaReader;
  readonly signer?: SolanaSigner | null;
  readonly gate?: LiquidityGate;
  readonly now?: () => number;
  readonly waitMs?: number;
}

export interface SolanaBuyInput {
  readonly userRefHash: string;
  readonly stock: SolanaStock;
  readonly usdcAmount: Money;
  readonly planId?: string | null;
}

export interface SolanaBuyResult {
  readonly id: string;
  readonly symbol: string;
  readonly network: 'mainnet' | 'sepolia';
  readonly chain: 'solana';
  readonly spent: string;
  readonly received: string;
  readonly signature: string;
  readonly explorerUrl: string | null;
  readonly pool: { readonly reserveUsd: number; readonly impactPct: number } | null;
  readonly mock: boolean;
}

/** An operator may tighten the gate at boot; nothing they set can loosen it past the floors. */
export function gateFromEnv(env: NodeJS.ProcessEnv = process.env): LiquidityGate {
  const reserve = Number(env.SOLANA_MIN_POOL_USD ?? MIN_RESERVE_USD);
  const impact = Number(env.SOLANA_MAX_IMPACT_PCT ?? MAX_IMPACT_PCT);
  if (!Number.isFinite(reserve) || !Number.isFinite(impact)) {
    throw new Error('SOLANA_MIN_POOL_USD and SOLANA_MAX_IMPACT_PCT must be numbers');
  }
  return {
    minReserveUsd: Math.max(RESERVE_FLOOR_USD, reserve),
    maxImpactPct: Math.min(IMPACT_CEILING_PCT, impact > 0 ? impact : MAX_IMPACT_PCT),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function buySolanaStock(deps: SolanaBuyDeps, input: SolanaBuyInput): Promise<SolanaBuyResult> {
  const now = deps.now?.() ?? Date.now();
  const { store, rules } = deps;
  const gate = deps.gate ?? gateFromEnv({});
  const { stock } = input;

  const record = async (
    outcome: 'bought' | 'refused' | 'failed',
    reason: string,
    extra: { txHash?: string | null; tokensAtomic?: string | null } = {},
  ): Promise<StockAttempt> =>
    store.recordStockAttempt({
      userRefHash: input.userRefHash,
      planId: input.planId ?? null,
      symbol: stock.symbol,
      usdcUnits: input.usdcAmount.units,
      network: rules.network,
      chain: 'solana',
      outcome,
      reason,
      txHash: extra.txHash ?? null,
      tokensAtomic: extra.tokensAtomic ?? null,
      now,
    });

  try {
    assertStockBuy({
      symbol: stock.symbol,
      amount: input.usdcAmount,
      spentThisWeek: { currency: 'USD', units: await store.stockSpentSince(input.userRefHash, now - FREQUENCIES.weekly * 1000) },
      rules,
    });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('internal', (error as Error)?.message || 'the buy was refused');
    await record('refused', failure.message);
    throw failure;
  }

  const usdcUnits = BigInt(input.usdcAmount.units) * 10_000n;

  if (rules.network === 'sepolia') {
    const liquidity = await deps.stocks.liquidity(stock.mint).catch(() => null);
    const decimals = liquidity?.decimals ?? 8;
    const price = liquidity?.priceUsd ?? null;
    // At a stated price when there is one, otherwise one token per USDC, which is what the Base mock does.
    const tokensAtomic = price && price > 0
      ? BigInt(Math.floor((input.usdcAmount.units / 100) * 10 ** decimals / price))
      : BigInt(input.usdcAmount.units) * 10n ** BigInt(decimals) / 100n;
    if (tokensAtomic <= 0n) {
      await record('refused', 'the amount is too small to buy a whole atomic unit of this token');
      throw new CommerceError('invalid_input', 'that amount is too small to buy any of this token');
    }
    const attempt = await record('bought', 'mock buy on Solana at the CoinGecko pool price; no transaction was sent', {
      txHash: null,
      tokensAtomic: tokensAtomic.toString(),
    });
    await store.addStockPosition(input.userRefHash, stock.symbol, tokensAtomic.toString(), now);
    return {
      id: `mock_${attempt.id.split('_')[1] ?? attempt.id}`,
      symbol: stock.symbol,
      network: 'sepolia',
      chain: 'solana',
      spent: formatMoney(input.usdcAmount),
      received: formatAtomic(tokensAtomic, decimals),
      signature: attempt.id,
      explorerUrl: null,
      pool: liquidity ? { reserveUsd: liquidity.reserveUsd, impactPct: 0 } : null,
      mock: true,
    };
  }

  let liquidity;
  try {
    liquidity = await deps.stocks.liquidity(stock.mint);
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('store_unavailable', 'the pool could not be read');
    await record('failed', failure.message);
    throw failure;
  }
  const usd = input.usdcAmount.units / 100;
  if (liquidity.reserveUsd < gate.minReserveUsd) {
    const message = `the pools under ${stock.symbol} hold $${liquidity.reserveUsd.toFixed(0)}, under the $${gate.minReserveUsd} this deployment will trade in; nothing was bought`;
    await record('refused', message);
    throw new CommerceError('forbidden', message, { reserve_usd: liquidity.reserveUsd, min_reserve_usd: gate.minReserveUsd });
  }
  if (usd > liquidity.reserveUsd * MAX_SHARE_OF_POOL) {
    const message = `${formatMoney(input.usdcAmount)} USDC is more than ${(MAX_SHARE_OF_POOL * 100).toFixed(0)}% of the $${liquidity.reserveUsd.toFixed(0)} under ${stock.symbol}; nothing was bought`;
    await record('refused', message);
    throw new CommerceError('spend_cap', message, { limit: 'pool_share', reserve_usd: liquidity.reserveUsd });
  }

  // A market that cannot absorb the buy is refused before the wallet is asked anything.
  if (!deps.signer) {
    await record('failed', 'no Solana signing key is configured, so nothing could be sent');
    throw new CommerceError('rail_unavailable', 'stock trading on Solana is not configured with a signing key');
  }

  let wallet: StockWallet;
  try {
    wallet = await userWallet({ store: deps.store, signer: deps.signer, chain: 'solana', userRefHash: input.userRefHash });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('rail_unavailable', 'your Solana wallet could not be created');
    await record('failed', failure.message);
    throw failure;
  }
  const taker = wallet.address;

  let quote;
  try {
    quote = await deps.jupiter.quote({
      inputMint: SOLANA_USDC_MINT,
      outputMint: stock.mint,
      amountUnits: usdcUnits,
      slippageBps: rules.slippageBps,
    });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('rail_unavailable', 'the swap could not be priced');
    await record('failed', failure.message);
    throw failure;
  }
  if (quote.priceImpactPct > gate.maxImpactPct) {
    const message = `filling this buy would move ${stock.symbol} by ${quote.priceImpactPct.toFixed(2)}%, over the ${gate.maxImpactPct}% this deployment allows; nothing was bought`;
    await record('refused', message);
    throw new CommerceError('spend_cap', message, { limit: 'price_impact', impact_pct: quote.priceImpactPct });
  }
  if (quote.minimumOut <= 0n) {
    await record('refused', 'the route would deliver no tokens after slippage; nothing was bought');
    throw new CommerceError('invalid_input', 'that amount is too small to buy any of this token');
  }

  let signature: string;
  try {
    const swap = await deps.jupiter.swap(quote, taker);
    const sent = await deps.signer.sendTransaction(
      swap.transaction,
      { inputMint: SOLANA_USDC_MINT, outputMint: stock.mint },
      wallet.walletId,
    );
    signature = sent.signature;
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('payment_failed', 'the swap was not sent');
    await record('failed', failure.message);
    throw failure;
  }

  // A signature that has not confirmed yet is not a failure, and it is not a fill either.
  const deadline = (deps.now?.() ?? Date.now()) + (deps.waitMs ?? 45_000);
  let outcome = await deps.cluster.outcome(signature, stock.mint, taker);
  while (outcome.status === 'pending' && Date.now() < deadline) {
    await sleep(2_500);
    outcome = await deps.cluster.outcome(signature, stock.mint, taker);
  }
  if (outcome.status === 'pending') {
    await record('failed', 'the swap was sent but has not confirmed yet; its outcome is unknown', { txHash: signature });
    throw new CommerceError('outcome_unknown', 'the swap was sent but has not confirmed; nothing is recorded as bought', {
      tx_hash: signature,
      explorer: solscanTx(signature),
    });
  }
  if (outcome.status === 'failed') {
    await record('failed', `the swap failed on chain${outcome.error ? `: ${outcome.error}` : ''}`, { txHash: signature });
    throw new CommerceError('payment_failed', 'the swap failed on chain; nothing was bought', {
      tx_hash: signature,
      explorer: solscanTx(signature),
    });
  }

  const received = outcome.tokensAtomic !== null && outcome.tokensAtomic > 0n ? outcome.tokensAtomic : quote.outAmount;
  const how = outcome.tokensAtomic !== null && outcome.tokensAtomic > 0n ? 'confirmed on Solana' : 'quoted on Solana; the receipt did not state the amount';
  const attempt = await record('bought', `swapped ${how} through Jupiter via ${quote.route.join(' → ') || 'one route'}`, {
    txHash: signature,
    tokensAtomic: received.toString(),
  });
  await store.addStockPosition(input.userRefHash, stock.symbol, received.toString(), now);
  return {
    id: attempt.id,
    symbol: stock.symbol,
    network: 'mainnet',
    chain: 'solana',
    spent: formatMoney(input.usdcAmount),
    received: formatAtomic(received, liquidity.decimals),
    signature,
    explorerUrl: solscanTx(signature),
    pool: { reserveUsd: liquidity.reserveUsd, impactPct: quote.priceImpactPct },
    mock: false,
  };
}

/** The catalogue entry the Base path already understands, so plans can name a Solana stock. */
export function asStockToken(stock: SolanaStock): StockToken {
  return { symbol: stock.symbol, name: stock.name, address: stock.mint, decimals: 8, iconUrl: stock.iconUrl };
}
