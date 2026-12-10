/** A plain SOL transfer, built here so the service needs no Solana SDK to move a fee test. */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const SYSTEM_TRANSFER = 2;

export function decodeBase58(text: string): Buffer {
  if (!text) throw new Error('base58 text is required');
  let value = 0n;
  for (const character of text) {
    const index = ALPHABET.indexOf(character);
    if (index < 0) throw new Error('not valid base58');
    value = value * 58n + BigInt(index);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const character of text) {
    if (character !== '1') break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

function shortvec(length: number): Buffer {
  const bytes: number[] = [];
  let remaining = length;
  for (;;) {
    const byte = remaining & 0x7f;
    remaining >>= 7;
    if (remaining === 0) {
      bytes.push(byte);
      return Buffer.from(bytes);
    }
    bytes.push(byte | 0x80);
  }
}

function checkKey(address: string): Buffer {
  const decoded = decodeBase58(address);
  if (decoded.length !== 32) throw new Error('a Solana address must decode to 32 bytes');
  return decoded;
}

export function checkBlockhash(blockhash: string): Buffer {
  const decoded = decodeBase58(blockhash);
  if (decoded.length !== 32) throw new Error('a blockhash must decode to 32 bytes');
  return decoded;
}

/**
 * An unsigned legacy transaction: one fee payer, one System transfer, signature slot zeroed.
 * Privy fills that slot, so the bytes here carry the message only.
 */
export function buildSolTransfer(input: { from: string; to: string; lamports: bigint; blockhash: string }): string {
  if (input.lamports <= 0n || input.lamports > 1_000_000_000_000n) throw new Error('a transfer must move a positive amount');
  const from = checkKey(input.from);
  const to = checkKey(input.to);
  const blockhash = checkBlockhash(input.blockhash);
  const system = checkKey(SYSTEM_PROGRAM);

  const data = Buffer.alloc(12);
  data.writeUInt32LE(SYSTEM_TRANSFER, 0);
  data.writeBigUInt64LE(input.lamports, 4);

  const message = Buffer.concat([
    Buffer.from([1, 0, 1]),
    shortvec(3),
    from,
    to,
    system,
    blockhash,
    shortvec(1),
    Buffer.from([2]),
    shortvec(2),
    Buffer.from([0, 1]),
    shortvec(12),
    data,
  ]);
  // One signature slot, zeroed until the wallet signs.
  return Buffer.concat([shortvec(1), Buffer.alloc(64), message]).toString('base64');
}
