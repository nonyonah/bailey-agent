/**
 * A transfer out of a person's wallet, on whichever network the deployment runs.
 *
 * The point of these is that a test-network send is a real transaction: it signs,
 * it returns a hash and an explorer link for the network it signed on, and it
 * never answers with the old `mock: true` that moved nothing. Money that is worth
 * something keeps its passkey; a test network does not need one.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { createApiServer } from '../src/api/server.ts';
import { parseMoney } from '../src/core/money.ts';
import { stockRulesFromEnv } from '../src/stocks/limits.ts';
import type { StockRuntime } from '../src/config.ts';

const RECIPIENT = `0x${'b7'.repeat(20)}`;
const HASH = `0x${'ab'.repeat(32)}`;

interface Call {
  readonly chainId: number;
  readonly asset: string;
  readonly to: string;
  readonly amountUnits: string;
  readonly walletId: string;
}

/** A signer that records the transfer it was asked for and returns a hash. */
function signerStub(calls: Call[]) {
  return {
    address: async () => `0x${'11'.repeat(20)}`,
    async walletFor(key: string) {
      return { walletId: `wallet_${key.slice(0, 12)}`, address: `0x${'11'.repeat(20)}` };
    },
    async send() {
      throw new Error('a transfer never goes through send');
    },
    async transfer(call: Call & { chainId: number }, walletId: string) {
      calls.push({ ...call, walletId });
      return { hash: HASH };
    },
  };
}

/** The stocks runtime with only what a send needs, since nothing here buys. */
function runtime(network: 'sepolia' | 'mainnet', calls: Call[]): StockRuntime {
  return {
    rules: stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: network }),
    catalogue: {} as never,
    dex: {} as never,
    chain: {} as never,
    signer: signerStub(calls) as never,
    solana: {
      stocks: {} as never,
      jupiter: {} as never,
      cluster: {} as never,
      signer: null,
      gate: { minReserveUsd: 0, maxImpactPct: 100 },
    },
  };
}

async function apiOn(network: 'sepolia' | 'mainnet') {
  const directory = await mkdtemp(path.join(tmpdir(), `commerce-send-${network}-`));
  const store = new Store(path.join(directory, 'send.db'));
  const developer = await store.registerDeveloper({ name: `send-${network}`, testMode: true });
  const calls: Call[] = [];
  const server = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: 'send-salt-0123456789abcdef012345',
    approvalSecret: 's'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000.00', 'NGN'),
      daily: parseMoney('200000.00', 'NGN'),
      weekly: parseMoney('1000000.00', 'NGN'),
      monthly: parseMoney('2000000.00', 'NGN'),
    }),
    stocks: runtime(network, calls),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    key: developer.apiKey,
    calls,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const send = (api: { base: string; key: string }, body: Record<string, unknown>) =>
  fetch(`${api.base}/v1/stocks/send`, {
    method: 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    body: JSON.stringify({ user_ref: 'person-network', ...body }),
  });

describe('a transfer on Base Sepolia', () => {
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('sepolia');
  });

  after(async () => {
    await api.close();
  });

  it('signs USDC for real and links the Sepolia explorer', async () => {
    const answered = await send(api, { chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '1.5' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 201, JSON.stringify(body));
    assert.equal(body.sent, true);
    assert.equal(body.mock, false);
    assert.equal(body.network, 'sepolia');
    assert.equal(body.signature, HASH);
    assert.equal(body.to, RECIPIENT);
    assert.match(String(body.explorer), /^https:\/\/sepolia\.basescan\.org\/tx\/0x/);

    const call = api.calls.at(-1);
    assert.equal(call?.chainId, 84532, 'the transfer signed on Sepolia, not mainnet');
    assert.equal(call?.asset, 'usdc');
    assert.equal(call?.to, RECIPIENT);
    assert.equal(call?.amountUnits, '1500000');
  });

  it('refuses a native send: this wallet holds stablecoins', async () => {
    const before = api.calls.length;
    const answered = await send(api, { chain: 'base', asset: 'native', to: RECIPIENT, amount: '0.01' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'invalid_input');
    assert.match(String(body.message), /stablecoins only/);
    assert.equal(api.calls.length, before, 'nothing was signed');
  });

  it('refuses a chain the stablecoin wallet does not move on', async () => {
    const answered = await send(api, { chain: 'solana', asset: 'usdc', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '1' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 400, JSON.stringify(body));
    assert.match(String(body.message), /Base only|moves on Base/);
  });

  it('still refuses an amount over the person’s cap, touching no wallet', async () => {
    const before = api.calls.length;
    const answered = await send(api, { chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '9999' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402, JSON.stringify(body));
    assert.equal(body.error, 'spend_cap');
    assert.equal(api.calls.length, before, 'nothing was signed');
  });
});

describe('a transfer on Base mainnet', () => {
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('mainnet');
  });

  after(async () => {
    await api.close();
  });

  it('waits for the person’s passkey before signing anything', async () => {
    const answered = await send(api, { chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '1' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 409, JSON.stringify(body));
    assert.equal(body.error, 'approval_required');
    assert.match(String(body.approval_url), /\/approve\?/);
    assert.match(String(body.approval_url), /chain=base&asset=usdc/);
    assert.equal(api.calls.length, 0, 'no signature before the passkey');
  });
});
