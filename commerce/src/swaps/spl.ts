/**
 * A USDC transfer on Solana, built as data so the signer can read it back.
 *
 * A stablecoin on Solana does not live in an address, it lives in a token account
 * owned by one. So a transfer needs the sender's token account, and the recipient's
 * — which may not exist yet, so the transaction also carries the idempotent
 * create. Both addresses are derived here from the owner and the mint, and the
 * signer is told exactly which accounts the transaction may touch.
 *
 * Nothing here holds a key: this produces an unsigned transaction whose one
 * signature slot is zeroed, and the signer script fills it after checking every
 * instruction pays the right token account the right amount.
 */
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { CommerceError } from '../core/errors.ts';

export const SPL_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SPL_ASSOCIATED_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
/** Circle's USDC, per cluster: the mint is what makes a token account "USDC". */
export const SOLANA_USDC: Record<'mainnet' | 'devnet', string> = {
  mainnet: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  devnet: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
};
export const USDC_DECIMALS = 6;
/** SPL TransferChecked, the instruction that names the mint and the decimals. */
const TRANSFER_CHECKED = 12;
/** CreateIdempotent, which is a no-op when the account is already there. */
const CREATE_IDEMPOTENT = 1;

/** The token account one owner holds for one mint. */
export function associatedTokenAddress(owner: string, mint: string): string {
  const program = new PublicKey(SPL_ASSOCIATED_PROGRAM);
  const [address] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(SPL_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()],
    program,
  );
  return address.toBase58();
}

export interface SplTransferPlan {
  readonly transaction: string;
  readonly amount_units: string;
  readonly amount: string;
  readonly symbol: string;
  readonly mint: string;
  readonly source_ata: string;
  readonly destination_ata: string;
  readonly created_destination: boolean;
}

/** Decimal text to whole token units, refusing anything finer than the mint allows. */
export function usdcUnits(amount: string): bigint {
  const match = /^(0|[1-9]\d{0,8})(?:\.(\d{1,6}))?$/.exec(amount.trim());
  if (!match) throw new CommerceError('invalid_input', 'an amount of USDC is decimal text with at most six places');
  const [, whole = '0', fraction = ''] = match;
  const units = BigInt(whole) * 10n ** 6n + BigInt(fraction.padEnd(6, '0') || '0');
  if (units <= 0n) throw new CommerceError('invalid_input', 'a transfer moves a positive amount');
  return units;
}

function unitText(units: bigint): string {
  const whole = units / 10n ** 6n;
  const fraction = (units % 10n ** 6n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

/**
 * One unsigned legacy transaction that moves USDC from a wallet to a recipient,
 * creating the recipient's token account when it is not there yet.
 */
export function buildUsdcTransfer(input: {
  from: string;
  to: string;
  mint: string;
  amount: string;
  blockhash: string;
  /** True only when the recipient has no token account for this mint yet. */
  createDestination: boolean;
}): SplTransferPlan {
  const units = usdcUnits(input.amount);
  const sourceAta = associatedTokenAddress(input.from, input.mint);
  const destinationAta = associatedTokenAddress(input.to, input.mint);
  const payer = new PublicKey(input.from);

  const instructions: TransactionInstruction[] = [];
  if (input.createDestination) {
    instructions.push(new TransactionInstruction({
      programId: new PublicKey(SPL_ASSOCIATED_PROGRAM),
      keys: [
        { pubkey: payer, isSigner: true, isWritable: true },
        { pubkey: new PublicKey(destinationAta), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(input.to), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(input.mint), isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: new PublicKey(SPL_PROGRAM), isSigner: false, isWritable: false },
      ],
      data: Buffer.from([CREATE_IDEMPOTENT]),
    }));
  }

  const data = Buffer.alloc(10);
  data.writeUInt8(TRANSFER_CHECKED, 0);
  data.writeBigUInt64LE(units, 1);
  data.writeUInt8(USDC_DECIMALS, 9);
  instructions.push(new TransactionInstruction({
    programId: new PublicKey(SPL_PROGRAM),
    keys: [
      { pubkey: new PublicKey(sourceAta), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(input.mint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(destinationAta), isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false },
    ],
    data,
  }));

  const transaction = new Transaction({ feePayer: payer, recentBlockhash: input.blockhash });
  for (const instruction of instructions) transaction.add(instruction);
  const message = transaction.compileMessage().serialize();
  // One signature slot, zeroed until the wallet signs: the message is what matters.
  const bytes = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), message]).toString('base64');

  return {
    transaction: bytes,
    amount_units: units.toString(),
    amount: unitText(units),
    symbol: 'USDC',
    mint: input.mint,
    source_ata: sourceAta,
    destination_ata: destinationAta,
    created_destination: input.createDestination,
  };
}
