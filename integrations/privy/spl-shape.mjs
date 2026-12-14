/**
 * The checks a USDC transfer has to pass before this service signs it.
 *
 * These live beside the signer rather than inside it so they can be tested without
 * a key, and they are a decoder, not a heuristic: every instruction is read back and
 * compared with what the caller said it was asking for. The two token accounts are
 * re-derived from the owner and the recipient rather than taken on trust, so the
 * transaction cannot be pointed at an account the recipient does not own. Anything
 * the transaction carries that was not named is a refusal, because this branch moves
 * a stablecoin and a stablecoin is money.
 */
import { PublicKey, Transaction } from '@solana/web3.js';

export const SPL_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SPL_ASSOCIATED_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const TRANSFER_CHECKED = 12;
const CREATE_IDEMPOTENT = 1;
/**
 * The most USDC one transaction may move. This is a backstop above the highest
 * limit a person can set (250 USDC), so it never contradicts a request the
 * service itself allowed; it stops a runaway caller.
 */
export const SEND_USDC_CAP = 1_000_000_000n;

/** The token account a holder has for a mint: theirs to receive, ours to spend from. */
function tokenAccount(owner, mint) {
  const [address] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(SPL_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()],
    new PublicKey(SPL_ASSOCIATED_PROGRAM),
  );
  return address.toBase58();
}

/**
 * Null when the transaction is exactly the transfer the caller described, or the
 * sentence explaining what it actually carries.
 */
export function checkSplTransfer(input) {
  let parsed;
  try {
    parsed = Transaction.from(Buffer.from(input.transaction, 'base64'));
  } catch {
    return 'the transaction did not decode';
  }

  // Both accounts are derived here, so a caller cannot nominate one of its own.
  const sourceAta = tokenAccount(input.owner, input.mint);
  const destinationAta = tokenAccount(input.to, input.mint);
  if (input.sourceAta !== sourceAta) return 'the money does not come from this wallet’s account';
  if (input.destinationAta !== destinationAta) return 'the money does not go to the recipient’s account';

  let transfers = 0;
  let creates = 0;
  for (const instruction of parsed.instructions) {
    const program = instruction.programId.toBase58();
    const keys = instruction.keys.map((key) => key.pubkey.toBase58());

    if (program === SPL_ASSOCIATED_PROGRAM) {
      creates += 1;
      if (creates > 1) return 'a transfer may create one token account';
      if (instruction.data.length !== 1 || instruction.data[0] !== CREATE_IDEMPOTENT) {
        return 'a token account is only created idempotently';
      }
      if (keys[1] !== destinationAta) return 'the created account is not the recipient’s';
      if (keys[2] !== input.to) return 'the created account does not belong to the recipient';
      if (keys[3] !== input.mint) return 'the created account is not for this token';
      continue;
    }

    if (program !== SPL_PROGRAM) return 'a transfer may only call the token program';
    if (instruction.data.length !== 10 || instruction.data[0] !== TRANSFER_CHECKED) {
      return 'a transfer is TransferChecked and nothing else';
    }
    transfers += 1;
    if (transfers > 1) return 'a transfer moves one amount once';
    if (instruction.data.readBigUInt64LE(1) !== BigInt(input.amountUnits)) {
      return 'the amount signed is not the amount asked for';
    }
    if (instruction.data[9] !== input.decimals) return 'the decimals signed are not this token’s';
    if (keys[0] !== sourceAta) return 'the money does not come from this wallet’s account';
    if (keys[1] !== input.mint) return 'the mint moved is not the token asked for';
    if (keys[2] !== destinationAta) return 'the money does not go to the recipient’s account';
    if (keys[3] !== input.owner) return 'the authority signing is not this wallet';
  }

  if (transfers !== 1) return 'a transfer moves exactly one amount';
  if (parsed.feePayer?.toBase58() !== input.owner) return 'the fee must come from this wallet';
  return null;
}
