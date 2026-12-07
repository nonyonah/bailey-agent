import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JupiterSwaps, SOL, USDC, toBaseUnits, fromSymbol, formatUnits, checkWallet, checkMints } from '../src/swaps/jupiter.ts';

const quoteBody = {
  inputMint: SOL, outputMint: USDC, inAmount: '100000000', outAmount: '6039956',
  otherAmountThreshold: '6009757', priceImpactPct: '0.0001', slippageBps: 50,
  routePlan: [{ swapInfo: { label: 'Meteora DLMM Pro' } }, { swapInfo: { label: 'Raydium' } }],
};

function fakeFetch(calls: string[], swap: Record<string, unknown> = { swapTransaction: 'base64tx', lastValidBlockHeight: 123 }) {
  return (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (String(input).includes('/quote')) return new Response(JSON.stringify(quoteBody), { status: 200 });
    if (String(input).includes('/swap')) return new Response(JSON.stringify(swap), { status: 200 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

describe('solana swaps', () => {
  it('turns decimal text into base units without float error', () => {
    assert.equal(toBaseUnits('0.1', SOL), '100000000');
    assert.equal(toBaseUnits('12.345678', USDC), '12345678');
    assert.throws(() => toBaseUnits('1.1234567891', SOL));
    assert.throws(() => toBaseUnits('0', SOL));
  });

  it('quotes through Jupiter and summarises the route', async () => {
    const calls: string[] = [];
    const quote = await new JupiterSwaps(fakeFetch(calls)).quote(SOL, USDC, '0.1');
    assert.equal(quote.outAmount, '6039956');
    assert.deepEqual(quote.routes, ['Meteora DLMM Pro', 'Raydium']);
    assert.match(calls[0] ?? '', /amount=100000000/);
    assert.match(calls[0] ?? '', /slippageBps=50/);
  });

  it('keeps slippage inside a sane band', async () => {
    const calls: string[] = [];
    await new JupiterSwaps(fakeFetch(calls)).quote(SOL, USDC, '0.1', 5000);
    assert.match(calls[0] ?? '', /slippageBps=300/);
  });

  it('refuses pairs it does not allowlist', () => {
    assert.throws(() => checkMints(SOL, 'SomeRandomMint111111111111111111111111111111'), /can be swapped/);
    assert.throws(() => checkMints(SOL, SOL), /same token/);
  });

  it('refuses a wallet that is not one, so a typo cannot build a transaction', async () => {
    assert.throws(() => checkWallet('not-a-wallet'));
    const calls: string[] = [];
    const swaps = new JupiterSwaps(fakeFetch(calls));
    const quote = await swaps.quote(SOL, USDC, '0.1');
    await assert.rejects(() => swaps.prepare(quote, 'nope'), /wallet address is required/);
  });

  it('returns the unsigned transaction and never a signature', async () => {
    const calls: string[] = [];
    const swaps = new JupiterSwaps(fakeFetch(calls));
    const quote = await swaps.quote(SOL, USDC, '0.1');
    const prepared = await swaps.prepare(quote, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.equal(prepared.swapTransaction, 'base64tx');
    assert.equal(JSON.stringify(prepared).includes('signature'), false);
  });

  it('maps symbols both ways', () => {
    assert.equal(fromSymbol('sol'), SOL);
    assert.equal(formatUnits('100000000', SOL), '0.1');
    assert.equal(formatUnits('6039956', USDC), '6.039956');
  });
});
