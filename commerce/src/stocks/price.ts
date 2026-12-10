/**
 * What a token is worth right now, in integer micro USDC, for the plans that
 * judge a dip before they buy.
 *
 * The mock network has one posted price — a token per USDC — so it needs no
 * fetch. On mainnet the price comes from the same aggregator the buy uses, read
 * with a one-dollar probe quote rather than a second pricing source that could
 * disagree with the venue that fills the order.
 */
import { CommerceError } from '../core/errors.ts';
import type { StockToken } from './api.ts';
import type { StockSigner } from './buy.ts';
import type { StockDex } from './dex.ts';
import { PRICE_SCALE } from './signals.ts';

/** One USDC in minor units, the probe the price is read with. */
const PROBE_USDC = 1_000_000n;

export interface PriceDeps {
  readonly dex: StockDex;
  readonly signer?: StockSigner | null;
  readonly network: 'sepolia' | 'mainnet';
}

export async function tokenPriceMicros(deps: PriceDeps, token: StockToken): Promise<number> {
  if (deps.network === 'sepolia') return PRICE_SCALE;
  if (!deps.signer) {
    throw new CommerceError('rail_unavailable', 'stock trading is not configured with a signing key, so no price can be read');
  }
  let taker: string;
  try {
    taker = await deps.signer.address();
  } catch {
    throw new CommerceError('rail_unavailable', 'the signing wallet did not answer, so no price could be read');
  }
  let plan;
  try {
    plan = await deps.dex.quote({ tokenOut: token.address, amountInUnits: PROBE_USDC, taker, slippageBps: 50 });
  } catch (error) {
    const failure = error instanceof CommerceError ? error : new CommerceError('store_unavailable', 'the price could not be read');
    throw failure;
  }
  if (plan.amountOutUnits <= 0n) {
    throw new CommerceError('store_unavailable', 'the aggregator priced this token at nothing');
  }
  const scale = 10n ** BigInt(token.decimals);
  const micros = (PROBE_USDC * scale) / plan.amountOutUnits;
  if (micros <= 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommerceError('store_unavailable', 'the aggregator returned a price out of range');
  }
  return Number(micros);
}
