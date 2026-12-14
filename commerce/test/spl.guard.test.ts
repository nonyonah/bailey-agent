/**
 * The signer's guard for a USDC transfer, tested without a key.
 *
 * This is the branch that can move a stablecoin, so the check is a decoder: every
 * instruction in the transaction is read back and compared with what the caller said
 * it was asking for. These hold it to that — the honest transaction passes, and each
 * way of bending it is refused with a sentence that says which part was wrong.
 */
// @ts-expect-error — a plain ESM module the signer shares; it has no type declarations.
import { checkSplTransfer, SEND_USDC_CAP } from '../../integrations/privy/spl-shape.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Transaction, TransactionInstruction, PublicKey } from '@solana/web3.js';
import { LIMIT_CEILINGS } from '../src/stocks/personlimits.ts';
import { SOLANA_USDC, associatedTokenAddress, buildUsdcTransfer, usdcUnits } from '../src/swaps/spl.ts';

const BLOCKHASH = '11111111111111111111111111111111';
const OWNER = 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP';
const RECIPIENT = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const MINT = SOLANA_USDC.devnet;

const check = (overrides: Record<string, unknown> = {}, build: Record<string, unknown> = {}) => {
  const plan = buildUsdcTransfer({
    from: OWNER, to: RECIPIENT, mint: MINT, amount: '0.5', blockhash: BLOCKHASH, createDestination: false, ...build,
  });
  return checkSplTransfer({
    transaction: plan.transaction,
    mint: MINT,
    to: RECIPIENT,
    owner: OWNER,
    sourceAta: plan.source_ata,
    destinationAta: plan.destination_ata,
    amountUnits: plan.amount_units,
    decimals: 6,
    ...overrides,
  });
};

describe('the guard on a USDC transfer', async () => {
  it('passes the transfer it was asked for', () => {
    assert.equal(check(), null);
  });

  it('passes one that also creates the recipient’s token account', () => {
    assert.equal(check({}, { createDestination: true }), null);
  });

  it('refuses an amount other than the one it was told', () => {
    assert.match(String(check({ amountUnits: '600000' })), /amount signed is not the amount asked for/);
  });

  it('refuses a different token', () => {
    assert.match(String(check({ mint: SOLANA_USDC.mainnet })), /does not come from this wallet’s account/);
  });

  it('refuses a different recipient, both with and without the create', () => {
    const other = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    assert.match(String(check({ to: other })), /does not go to the recipient/);
    assert.match(String(check({ to: other }, { createDestination: true })), /does not go to the recipient/);
  });

  it('refuses a token account the recipient does not own', () => {
    const stranger = associatedTokenAddress('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', MINT);
    assert.match(String(check({ destinationAta: stranger })), /does not go to the recipient/);
    assert.match(String(check({ sourceAta: stranger })), /does not come from this wallet/);
  });

  it('refuses a transaction it did not build', () => {
    const stray = new Transaction({ feePayer: new PublicKey(OWNER), recentBlockhash: BLOCKHASH }).add(
      new TransactionInstruction({ programId: new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'), keys: [], data: Buffer.alloc(0) }),
    );
    const message = stray.compileMessage().serialize();
    const transaction = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), message]).toString('base64');
    assert.match(String(check({ transaction })), /only call the token program/);
  });

  it('refuses a transfer signed as somebody else', () => {
    assert.match(String(check({ owner: RECIPIENT })), /does not come from this wallet’s account/);
  });

  it('sits above the highest limit a person can set, so it never contradicts one', () => {
    assert.ok(
      SEND_USDC_CAP > usdcUnits(LIMIT_CEILINGS.send_usdc),
      'a backstop under the person ceiling refuses sends the service itself allowed',
    );
  });

  it('derives the destination account from the recipient, never from the caller', () => {
    const plan = buildUsdcTransfer({ from: OWNER, to: RECIPIENT, mint: MINT, amount: '1', blockhash: BLOCKHASH, createDestination: false });
    assert.equal(plan.destination_ata, associatedTokenAddress(RECIPIENT, MINT));
  });
});
