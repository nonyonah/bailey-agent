import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSolTransfer, decodeBase58 } from '../src/swaps/transfer.ts';

const FROM = '4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt';
const TO = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const BLOCKHASH = '11111111111111111111111111111111';

function bytes(transaction: string): Buffer {
  return Buffer.from(transaction, 'base64');
}

describe('solana transfer', () => {
  it('builds one signed slot, one fee payer and one System transfer', () => {
    const raw = bytes(buildSolTransfer({ from: FROM, to: TO, lamports: 10_000_000n, blockhash: BLOCKHASH }));
    // shortvec(1) signature slot + 64 zero bytes, then the message
    assert.equal(raw[0], 1);
    assert.deepEqual([...raw.subarray(1, 65)], new Array(64).fill(0));
    const message = raw.subarray(65);
    assert.deepEqual([...message.subarray(0, 4)], [1, 0, 1, 3], 'header then three account keys');
    assert.deepEqual(message.subarray(4, 36), decodeBase58(FROM));
    assert.deepEqual(message.subarray(36, 68), decodeBase58(TO));
    assert.deepEqual(message.subarray(68, 100), Buffer.alloc(32), 'the System program is all zeroes');
    assert.deepEqual(message.subarray(100, 132), decodeBase58(BLOCKHASH));
    const tail = message.subarray(132);
    assert.equal(tail[0], 1, 'one instruction');
    assert.equal(tail[1], 2, 'the System program sits at index 2');
    assert.equal(tail[2], 2, 'two accounts');
    assert.deepEqual([...tail.subarray(3, 5)], [0, 1], 'from then to');
    assert.equal(tail[5], 12, 'twelve bytes of data');
    assert.equal(tail.readUInt32LE(6), 2, 'the transfer instruction index');
    assert.equal(tail.readBigUInt64LE(10), 10_000_000n);
  });

  it('refuses an address that is not 32 bytes and an empty amount', () => {
    assert.throws(() => buildSolTransfer({ from: 'not-base58-0OIl', to: TO, lamports: 1n, blockhash: BLOCKHASH }), /base58|32 bytes/);
    assert.throws(() => buildSolTransfer({ from: FROM, to: TO, lamports: 0n, blockhash: BLOCKHASH }), /positive/);
    assert.throws(() => buildSolTransfer({ from: FROM, to: TO, lamports: 1n, blockhash: 'nope' }), /base58|32 bytes/);
  });

  it('decodes the all-zero System program address to 32 zero bytes', () => {
    assert.deepEqual(decodeBase58('11111111111111111111111111111111'), Buffer.alloc(32));
  });
});
