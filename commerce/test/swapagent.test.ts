import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry, MemorySearchCache, type MerchantAdapter } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';
import { createApiServer } from '../src/api/server.ts';
import { SOL, USDC } from '../src/swaps/jupiter.ts';

const caps = { perOrder: parseMoney('50000.00', 'NGN'), daily: parseMoney('200000.00', 'NGN'),
               weekly: parseMoney('1000000.00', 'NGN'), monthly: parseMoney('2000000.00', 'NGN') };

const quoteBody = { inputMint: SOL, outputMint: USDC, inAmount: '50000000', outAmount: '3019409',
                    otherAmountThreshold: '3003994', priceImpactPct: '0.0001', slippageBps: 50,
                    routePlan: [{ swapInfo: { label: 'Hadron' } }] };

describe('agent-signed swaps', () => {
  let api: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  let key: string;
  let store: Store;
  let directory: string;
  const signed: string[] = [];

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-swapagent-'));
    store = new Store(path.join(directory, 'commerce.db'));
    key = (await store.registerDeveloper({ name: 'Swap Co', testMode: true })).apiKey;
    const registry = new AdapterRegistry();
    registry.register({ id: 'jumia', modes: ['handoff'], rails: ['bank_transfer'], allowlist: ['jumia.com.ng'],
      async search() { return { items: [], cached: false }; },
      async item() { throw new Error('not used'); },
      async quote() { throw new Error('not used'); },
      async startOrder() { throw new Error('not used'); },
      async getStatus() { return null; } } satisfies MerchantAdapter & { cache?: MemorySearchCache });

    const realFetch = globalThis.fetch;
    // Jupiter is stubbed; the rest of the service keeps its own transport.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
        const amount = new URL(url).searchParams.get('amount') ?? quoteBody.inAmount;
        return new Response(JSON.stringify({ ...quoteBody, inAmount: amount }), { status: 200 });
      }
      if (url.includes('lite-api.jup.ag/swap/v1/swap')) return new Response(JSON.stringify({ swapTransaction: 'TXBASE64', lastValidBlockHeight: 1 }), { status: 200 });
      return realFetch(input, init);
    }) as typeof fetch;

    api = createApiServer({
      store, registry, userSalt: 's'.repeat(32), approvalSecret: 's'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test', caps: () => caps,
      privy: { async address() { return '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'; },
               async signAndSend(tx: string) { signed.push(tx); return { signature: 'sig_from_privy', transactionId: 'tx_1' }; } },
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const post = (pathname: string, body: unknown) => fetch(`${baseUrl}${pathname}`, {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('builds the swap for the agent wallet and does not sign until the link is used', async () => {
    const prepared = await post('/v1/swap/prepare', { input: 'SOL', output: 'USDC', amount: '0.05', mode: 'agent' });
    assert.equal(prepared.status, 200);
    const body = (await prepared.json()) as { approval_url: string; mode: string; wallet: string };
    assert.equal(body.mode, 'agent');
    assert.equal(body.wallet, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.equal(signed.length, 0, 'nothing is signed before approval');

    const token = new URL(body.approval_url).searchParams.get('t')!;
    const executed = await post('/v1/swap/execute', { t: token });
    assert.equal(executed.status, 200);
    const result = (await executed.json()) as { signature: string };
    assert.equal(result.signature, 'sig_from_privy');
    assert.deepEqual(signed, ['TXBASE64']);

    const again = await post('/v1/swap/execute', { t: token });
    assert.equal(again.status, 404, 'a swap link is single use');
  });

  it('states the agent wallet address the person can fund', async () => {
    const response = await fetch(`${baseUrl}/v1/swap/wallet`, { headers: { 'x-api-key': key } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { address: string; chain: string; network: string; balances: Record<string, number | null> };
    assert.equal(body.address, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.equal(body.chain, 'solana');
    assert.equal(body.network, 'mainnet');
    assert.deepEqual(Object.keys(body.balances).sort(), ['devnet', 'mainnet']);
  });

  it('prepares a devnet SOL transfer behind the same approval link', async () => {
    const signedBefore = signed.length;
    const prepared = await post('/v1/transfer/prepare', { to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '0.01', network: 'devnet' });
    assert.equal(prepared.status, 200);
    const body = (await prepared.json()) as { summary: string; network: string; approval_url: string };
    assert.equal(body.network, 'devnet');
    assert.match(body.summary, /0\.01 SOL/);
    assert.match(body.approval_url, /\/swap\?t=/);
    assert.equal(signed.length, signedBefore, 'nothing is signed before approval');
  });

  it('refuses a transfer over the cap and a destination that is not an address', async () => {
    const over = await post('/v1/transfer/prepare', { to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '1', network: 'devnet' });
    assert.equal(over.status, 402);
    const bad = await post('/v1/transfer/prepare', { to: 'not-an-address', amount: '0.01', network: 'devnet' });
    assert.equal(bad.status, 400);
  });

  it('reports why the agent wallet could not sign instead of a bare 500', async () => {
    const registry = new AdapterRegistry();
    const failing = createApiServer({
      store, registry, userSalt: 's'.repeat(32), approvalSecret: 's'.repeat(40),
      reviewBaseUrl: 'https://review.bailey.test', caps: () => caps,
      privy: { async address() { return '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'; },
               async signAndSend() { throw new Error('the agent wallet has no SOL for the network fee; fund it and quote again'); } },
    });
    await new Promise<void>((resolve) => failing.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`;
    try {
      const prepared = await fetch(`${url}/v1/swap/prepare`, { method: 'POST',
        headers: { 'x-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'SOL', output: 'USDC', amount: '0.05', mode: 'agent' }) });
      const body = (await prepared.json()) as { approval_url: string };
      const token = new URL(body.approval_url).searchParams.get('t')!;
      const executed = await fetch(`${url}/v1/swap/execute`, { method: 'POST',
        headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ t: token }) });
      assert.equal(executed.status, 503);
      const failure = (await executed.json()) as { error: string; message: string };
      assert.equal(failure.error, 'store_unavailable');
      assert.match(failure.message, /no SOL for the network fee/);
    } finally {
      await new Promise<void>((resolve) => failing.close(() => resolve()));
    }
  });

  it('refuses a swap larger than the cap before any transaction exists', async () => {
    const response = await post('/v1/swap/prepare', { input: 'SOL', output: 'USDC', amount: '50', mode: 'agent' });
    assert.equal(response.status, 402);
  });
});
