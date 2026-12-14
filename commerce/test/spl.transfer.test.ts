/**
 * A USDC transfer on Solana has to be exactly two instructions in the right order,
 * or the chain takes the money and the recipient's token account is not there to
 * take it. So the bytes are read back here rather than trusted.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey, Transaction } from '@solana/web3.js';
import {
  SPL_ASSOCIATED_PROGRAM,
  SOLANA_USDC,
  SPL_PROGRAM,
  associatedTokenAddress,
  buildUsdcTransfer,
  usdcUnits,
} from '../src/swaps/spl.ts';

const BLOCKHASH = '11111111111111111111111111111111';
const OWNER = 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP';
const RECIPIENT = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const MINT = SOLANA_USDC.devnet;

const plan = (overrides: Record<string, unknown> = {}) =>
  buildUsdcTransfer({ from: OWNER, to: RECIPIENT, mint: MINT, amount: '0.5', blockhash: BLOCKHASH, createDestination: false, ...overrides });

/** The instructions an unsigned transfer carries, decoded back out of its bytes. */
function instructions(transaction: string) {
  const parsed = Transaction.from(Buffer.from(transaction, 'base64'));
  return parsed.instructions.map((instruction) => ({
    program: instruction.programId.toBase58(),
    keys: instruction.keys.map((key) => key.pubkey.toBase58()),
    data: instruction.data,
  }));
}

describe('building a USDC transfer', async () => {
  it('derives the token account each side holds for that mint', () => {
    const once = associatedTokenAddress(OWNER, MINT);
    assert.equal(once, associatedTokenAddress(OWNER, MINT), 'derivation is deterministic');
    assert.notEqual(once, associatedTokenAddress(RECIPIENT, MINT));
    assert.notEqual(once, associatedTokenAddress(OWNER, SOLANA_USDC.mainnet), 'devnet USDC is not mainnet USDC');
  });

  it('moves the amount in the mint’s own units and names the mint it checked', () => {
    const [transfer] = instructions(plan().transaction).filter((instruction) => instruction.program === SPL_PROGRAM);
    assert.ok(transfer);
    assert.equal(transfer.data[0], 12, 'TransferChecked, not the unchecked transfer');
    assert.equal(transfer.data.readBigUInt64LE(1), 500_000n);
    assert.equal(transfer.data[9], 6, 'six decimals, the mint’s own');
    assert.equal(transfer.keys[1], MINT);
  });

  it('pays from the sender’s token account to the recipient’s', () => {
    const shape = plan();
    const transfer = instructions(shape.transaction).find((instruction) => instruction.program === SPL_PROGRAM);
    assert.equal(transfer?.keys[0], shape.source_ata);
    assert.equal(transfer?.keys[2], shape.destination_ata);
    assert.equal(transfer?.keys[3], OWNER, 'the sender is the authority that signs');
    assert.equal(shape.destination_ata, associatedTokenAddress(RECIPIENT, MINT));
  });

  it('creates the recipient’s token account only when it is missing, and idempotently', () => {
    const without = instructions(plan().transaction);
    assert.equal(without.length, 1, 'a recipient that is ready needs no create');

    const withCreate = plan({ createDestination: true });
    const both = instructions(withCreate.transaction);
    assert.equal(both.length, 2);
    const [create, transfer] = both;
    assert.equal(create?.program, SPL_ASSOCIATED_PROGRAM);
    assert.deepEqual([...create!.data], [1], 'CreateIdempotent, so a race is harmless');
    assert.equal(create?.keys[1], withCreate.destination_ata);
    assert.equal(create?.keys[2], RECIPIENT, 'the account belongs to the recipient');
    assert.equal(create?.keys[3], MINT);
    assert.equal(transfer?.program, SPL_PROGRAM, 'the transfer comes second');
    assert.equal(withCreate.created_destination, true);
  });

  it('pays the fee from the sender’s own wallet', () => {
    const parsed = Transaction.from(Buffer.from(plan().transaction, 'base64'));
    assert.equal(parsed.feePayer?.toBase58(), OWNER);
    assert.ok(parsed.signature === null || parsed.signature.every((byte) => byte === 0), 'nothing is signed here');
  });

  it('refuses an amount finer than the mint allows, or nothing at all', () => {
    assert.equal(usdcUnits('1.25'), 1_250_000n);
    assert.throws(() => usdcUnits('0.0000001'), /six places/);
    assert.throws(() => usdcUnits('0'), /positive/);
    assert.throws(() => usdcUnits('-1'), /decimal text/);
  });
});
