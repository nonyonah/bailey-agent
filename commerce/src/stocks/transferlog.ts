/**
 * Every transfer out of a person's wallet, whichever chain it left from.
 *
 * A transfer that is signed and sent lands in `stock_transfers` with the hash a
 * chain explorer answers to; one whose signing or sending refused lands with the
 * reason and no hash. Both are kept, because a log that shows only the happy path
 * cannot answer "did that go through?".
 */
import type { StockTransfer } from '../core/store.ts';

export interface StockTransferView {
  readonly id: string;
  readonly chain: 'base' | 'solana';
  readonly asset: string;
  readonly symbol: string;
  readonly amount: string;
  readonly amount_units: string;
  readonly to: string;
  readonly network: 'sepolia' | 'mainnet';
  readonly outcome: 'sent' | 'failed';
  readonly tx_hash: string | null;
  readonly explorer: string | null;
  readonly reason: string | null;
  readonly at: string;
}

export function stockTransferView(transfer: StockTransfer): StockTransferView {
  return {
    id: transfer.id,
    chain: transfer.chain,
    asset: transfer.asset,
    symbol: transfer.symbol,
    amount: transfer.amount,
    amount_units: transfer.amountUnits,
    to: transfer.to,
    network: transfer.network,
    outcome: transfer.outcome,
    tx_hash: transfer.txHash,
    explorer: transfer.explorer,
    reason: transfer.reason,
    at: new Date(transfer.at).toISOString(),
  };
}

/** One line per transfer, for an answer that must not become a table. */
export function describeTransfers(transfers: readonly StockTransfer[]): string {
  if (transfers.length === 0) return 'No transfers out of this wallet yet.';
  return transfers
    .map((transfer) => {
      const when = new Date(transfer.at).toISOString().slice(0, 16).replace('T', ' ');
      const state = transfer.outcome === 'sent' ? 'sent' : `failed: ${transfer.reason ?? 'no reason given'}`;
      const link = transfer.explorer ? ` ${transfer.explorer}` : '';
      return `${when} ${transfer.amount} ${transfer.symbol} on ${transfer.chain} to ${transfer.to} — ${state}${link}`;
    })
    .join('\n');
}
