/**
 * A wallet a person trades from.
 *
 * Every person gets their own, created once by the signing script and kept
 * against their hashed reference, so no two people ever see the same address and
 * one person's USDC is never spent on another's order. The key is derived from
 * who the person is and which rail it is, so a create that is retried — by a
 * timeout, by two requests at once — returns the wallet that already exists.
 */
import { CommerceError } from '../core/errors.ts';
import type { Store, StockChain } from '../core/store.ts';

export interface StockWallet {
  readonly walletId: string;
  readonly address: string;
}

/** What a signer has to be able to do for a person's wallet to exist. */
export interface WalletCreator {
  walletFor(idempotencyKey: string): Promise<StockWallet>;
}

export interface UserWalletInput {
  readonly store: Store;
  readonly signer?: WalletCreator | null;
  readonly chain: StockChain;
  readonly userRefHash: string;
  readonly now?: number;
}

/** The idempotency key is the person and the rail, nothing else. */
export function walletKey(chain: StockChain, userRefHash: string): string {
  return `bailey-${chain}-${userRefHash}`;
}

export async function userWallet(input: UserWalletInput): Promise<StockWallet> {
  const existing = await input.store.stockWallet(input.userRefHash, input.chain);
  if (existing) return existing;
  if (!input.signer) {
    throw new CommerceError('rail_unavailable', `no ${input.chain} signing wallet is configured on this deployment`);
  }
  let created: StockWallet;
  try {
    created = await input.signer.walletFor(walletKey(input.chain, input.userRefHash));
  } catch (error) {
    if (error instanceof CommerceError) throw error;
    throw new CommerceError('rail_unavailable', `a ${input.chain} wallet could not be created`);
  }
  // Two requests can race here; the table keeps the first row and both callers
  // read it back, so everybody agrees on one address.
  return input.store.saveStockWallet({
    userRefHash: input.userRefHash,
    chain: input.chain,
    walletId: created.walletId,
    address: created.address,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}
