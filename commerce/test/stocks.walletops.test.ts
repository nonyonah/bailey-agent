/**
 * What a wallet holds and what one transfer may move.
 *
 * The point of these is the difference between "nothing there" and "we could not
 * ask": a failed chain read is reported as an error, never as a zero, because a
 * person deciding whether to fund a wallet is reading this.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError } from '../src/core/errors.ts';
import { decodeBase58 } from '../src/swaps/transfer.ts';
import { BASE_USDC } from '../src/stocks/chain.ts';
import { SOLANA_USDC_MINT } from '../src/stocks/solana.ts';
import {
  NATIVE,
  SEND_CAP,
  parseUnits,
  planBaseTransfer,
  planSolanaTransfer,
  readBaseBalance,
  readSolanaBalance,
  unitString,
  usdcTransferData,
  validateSend,
} from '../src/stocks/walletops.ts';

const OWNER = `0x${'a4'.repeat(20)}`;
const RECIPIENT = `0x${'b7'.repeat(20)}`;
const SOL_OWNER = '4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt';
const SOL_RECIPIENT = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const BLOCKHASH = '11111111111111111111111111111111';

/** A fetch that answers by JSON-RPC method and records the bodies it was sent. */
function chainStub(answers: Record<string, unknown>, status = 200) {
  const sent: Array<{ method: string; params: unknown }> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown };
    sent.push(body);
    return new Response(JSON.stringify(answers[body.method] ?? { result: null }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const code = async (work: () => unknown): Promise<string> => {
  try {
    await work();
    return 'no error';
  } catch (error) {
    assert.ok(error instanceof CommerceError, `expected a CommerceError, got ${String(error)}`);
    return error.code;
  }
};

describe('decimal text and integer units', () => {
  it('writes a balance back as the chain holds it, without invented zeros', () => {
    assert.equal(unitString(0n, 18), '0');
    assert.equal(unitString(1_500_000n, 6), '1.5');
    assert.equal(unitString(2n * 10n ** 18n, 18), '2');
    assert.equal(unitString(1n, 18), '0.000000000000000001');
    assert.equal(unitString(50_000_000n, 9), '0.05');
  });

  it('reads an amount only as plain decimal text', async () => {
    assert.equal(parseUnits('1.5', 6), 1_500_000n);
    assert.equal(parseUnits('0.05', 9), 50_000_000n);
    assert.equal(parseUnits('25', 6), 25_000_000n);
    for (const bad of ['', '0', '0.0', '-1', '1e6', ' 1', '01', '1.', '.5', '1,5', '1.1234567']) {
      assert.equal(await code(() => parseUnits(bad, 6)), 'invalid_input', bad);
    }
  });
});

describe('reading Base', () => {
  it('reports ETH and USDC as the chain answers', async () => {
    const { sent, fetchImpl } = chainStub({
      eth_getBalance: { jsonrpc: '2.0', id: 1, result: '0x1bc16d674ec80000' },
      eth_call: { jsonrpc: '2.0', id: 2, result: '0x0f4240' },
    });
    const balance = await readBaseBalance(OWNER, { fetchImpl });
    assert.deepEqual(
      { native: balance.native, usdc: balance.usdc, error: balance.error, read_on: balance.read_on },
      { native: '2', usdc: '1', error: null, read_on: 'mainnet' },
    );
    assert.equal(balance.native_symbol, 'ETH');
    assert.equal(balance.address, OWNER);
    const call = sent.find((body) => body.method === 'eth_call');
    assert.deepEqual(call?.params, [{ to: BASE_USDC, data: `0x70a08231${OWNER.slice(2).padStart(64, '0')}` }, 'latest']);
  });

  it('says the read failed instead of claiming a zero balance', async () => {
    const { fetchImpl } = chainStub({}, 502);
    const balance = await readBaseBalance(OWNER, { fetchImpl });
    assert.equal(balance.native, null);
    assert.equal(balance.usdc, null);
    assert.match(balance.error ?? '', /HTTP 502/);
  });

  it('refuses to read an address that is not a Base address', async () => {
    const { sent, fetchImpl } = chainStub({});
    const balance = await readBaseBalance('bc1qnotbase', { fetchImpl });
    assert.equal(balance.error, 'that is not a Base address');
    assert.deepEqual(sent, [], 'nothing is asked of a chain on a malformed address');
  });
});

describe('reading Solana', () => {
  it('adds every USDC token account the owner holds', async () => {
    const { sent, fetchImpl } = chainStub({
      getBalance: { result: { context: { slot: 1 }, value: 2_500_000_000 } },
      getTokenAccountsByOwner: {
        result: {
          value: [
            { account: { data: { parsed: { info: { tokenAmount: { amount: '500000' } } } } } },
            { account: { data: { parsed: { info: { tokenAmount: { amount: '250000' } } } } } },
          ],
        },
      },
    });
    const balance = await readSolanaBalance(SOL_OWNER, { fetchImpl });
    assert.deepEqual(
      { native: balance.native, usdc: balance.usdc, error: balance.error },
      { native: '2.5', usdc: '0.75', error: null },
    );
    const tokens = sent.find((body) => body.method === 'getTokenAccountsByOwner');
    assert.deepEqual(tokens?.params, [SOL_OWNER, { mint: SOLANA_USDC_MINT }, { encoding: 'jsonParsed' }]);
  });

  it('treats a pool with no token account as zero USDC, since the chain answered', async () => {
    const { fetchImpl } = chainStub({
      getBalance: { result: { value: 0 } },
      getTokenAccountsByOwner: { result: { value: [] } },
    });
    const balance = await readSolanaBalance(SOL_OWNER, { fetchImpl });
    assert.equal(balance.native, '0');
    assert.equal(balance.usdc, '0');
    assert.equal(balance.error, null);
  });

  it('reports an unreadable answer as an error, not as an empty wallet', async () => {
    const { fetchImpl } = chainStub({ getBalance: { result: { value: 'lots' } }, getTokenAccountsByOwner: { result: { value: [] } } });
    const balance = await readSolanaBalance(SOL_OWNER, { fetchImpl });
    assert.equal(balance.native, null);
    assert.match(balance.error ?? '', /unreadable balance/);
  });
});

describe('one transfer out of a wallet', () => {
  it('caps what a single send may move, in the asset’s own units', async () => {
    assert.equal(await code(() => validateSend({ chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '25' })), 'no error');
    assert.equal(await code(() => validateSend({ chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '25.01' })), 'spend_cap');
    assert.equal(await code(() => validateSend({ chain: 'solana', asset: 'native', to: SOL_RECIPIENT, amount: '0.05' })), 'no error');
    assert.equal(await code(() => validateSend({ chain: 'solana', asset: 'native', to: SOL_RECIPIENT, amount: '0.051' })), 'spend_cap');
    assert.equal(await code(() => validateSend({ chain: 'base', asset: 'native', to: RECIPIENT, amount: '0.0501' })), 'spend_cap');
    assert.equal(SEND_CAP.usdc, 25_000_000n);
  });

  it('checks the recipient before it checks the amount', async () => {
    assert.equal(await code(() => validateSend({ chain: 'base', asset: 'usdc', to: 'nope', amount: '1' })), 'invalid_input');
    assert.equal(await code(() => validateSend({ chain: 'solana', asset: 'native', to: 'nope', amount: '0.01' })), 'invalid_input');
    assert.equal(await code(() => validateSend({ chain: 'base', asset: 'usdc', to: SOL_RECIPIENT, amount: '1' })), 'invalid_input');
  });

  it('refuses USDC on Solana in words, because the recipient needs a token account', async () => {
    const error = await (async () => {
      try {
        planSolanaTransfer({ asset: 'usdc', from: SOL_OWNER, to: SOL_RECIPIENT, amount: '1', blockhash: BLOCKHASH });
      } catch (thrown) {
        return thrown as CommerceError;
      }
      return null;
    })();
    assert.equal(error?.code, 'invalid_input');
    assert.match(error?.message ?? '', /token account/);
  });

  it('builds USDC on Base as a call to the USDC contract', () => {
    const plan = planBaseTransfer({ asset: 'usdc', to: RECIPIENT, amount: '1.5' });
    assert.equal(plan.to.toLowerCase(), BASE_USDC.toLowerCase());
    assert.equal(plan.value, '0x0');
    assert.equal(plan.chain_id, 8453);
    assert.equal(plan.amount, '1.5');
    assert.equal(plan.symbol, 'USDC');
    assert.equal(plan.cap, '25');
    assert.equal(plan.data, `0xa9059cbb${RECIPIENT.slice(2).padStart(64, '0')}${(1_500_000).toString(16).padStart(64, '0')}`);
    assert.match(plan.data, /^0xa9059cbb[0-9a-f]{128}$/);
  });

  it('builds ETH on Base as a plain value transfer', () => {
    const plan = planBaseTransfer({ asset: 'native', to: RECIPIENT, amount: '0.01' });
    assert.equal(plan.to, RECIPIENT);
    assert.equal(plan.data, '0x');
    assert.equal(plan.value, `0x${(10_000_000_000_000_000n).toString(16)}`);
    assert.equal(plan.amount, '0.01');
    assert.equal(plan.symbol, NATIVE.base.symbol);
    assert.equal(plan.cap, '0.05');
  });

  it('builds a SOL transfer the signer can fill, carrying the right recipient', () => {
    const plan = planSolanaTransfer({ asset: 'native', from: SOL_OWNER, to: SOL_RECIPIENT, amount: '0.03', blockhash: BLOCKHASH });
    assert.equal(plan.lamports, 30_000_000n);
    assert.equal(plan.amount, '0.03');
    assert.equal(plan.to, SOL_RECIPIENT);
    assert.equal(plan.symbol, 'SOL');
    assert.equal(plan.cap, '0.05');
    const raw = Buffer.from(plan.transaction, 'base64');
    assert.equal(raw[0], 1, 'one signature slot for the signer to fill');
    assert.deepEqual([...raw.subarray(1, 65)], new Array(64).fill(0), 'nothing is pre-signed');
    assert.ok(raw.includes(decodeBase58(SOL_RECIPIENT)), 'the transfer names the recipient');
    assert.ok(raw.includes(decodeBase58(SOL_OWNER)), 'the fee payer is this wallet');
  });

  it('refuses a USDC transfer whose amount does not fit six decimals', () => {
    assert.throws(() => usdcTransferData(RECIPIENT, 0n), /positive/);
    assert.throws(() => planBaseTransfer({ asset: 'usdc', to: RECIPIENT, amount: '0.0000001' }), /decimal places/);
  });
});
