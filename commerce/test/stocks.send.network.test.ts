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
import { Transaction } from '@solana/web3.js';
import { SOLANA_USDC, SPL_ASSOCIATED_PROGRAM, SPL_PROGRAM, associatedTokenAddress } from '../src/swaps/spl.ts';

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

interface SolanaCall {
  readonly to: string;
  readonly lamports: bigint;
  readonly cluster: string;
  readonly walletId: string;
}

interface UsdcCall {
  readonly to: string;
  readonly destinationAta: string;
  readonly amountUnits: bigint;
  readonly cluster: string;
  readonly walletId: string;
  /** The instructions the signed transaction actually carries, decoded. */
  readonly programs: readonly string[];
}

/** A Solana signer that records the transfer and returns a signature. */
function solanaStub(calls: SolanaCall[], usdcCalls: UsdcCall[] = []) {
  return {
    address: async () => 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP',
    async walletFor(key: string) {
      return { walletId: `wallet_${key.slice(0, 12)}`, address: 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP' };
    },
    async sendTransaction() {
      throw new Error('a swap never goes through sendTransaction in this test');
    },
    async sendTransfer(transaction: string, expected: { to: string; lamports: bigint }, walletId: string, options?: { cluster?: string }) {
      calls.push({ to: expected.to, lamports: expected.lamports, cluster: options?.cluster ?? 'mainnet', walletId });
      return { signature: '5'.repeat(64) };
    },
    async sendUsdc(
      transaction: string,
      expected: { to: string; mint: string; sourceAta: string; destinationAta: string; amountUnits: bigint },
      walletId: string,
      options?: { cluster?: string },
    ) {
      const parsed = Transaction.from(Buffer.from(transaction, 'base64'));
      usdcCalls.push({
        to: expected.to,
        destinationAta: expected.destinationAta,
        amountUnits: expected.amountUnits,
        cluster: options?.cluster ?? 'mainnet',
        walletId,
        programs: parsed.instructions.map((instruction) => instruction.programId.toBase58()),
      });
      return { signature: '5'.repeat(64) };
    },
  };
}

/** The stocks runtime with only what a send needs, since nothing here buys. */
function runtime(
  network: 'sepolia' | 'mainnet',
  calls: Call[],
  solanaCalls?: SolanaCall[],
  usdcCalls?: UsdcCall[],
  failTransfer?: string,
): StockRuntime {
  const signer = signerStub(calls);
  return {
    rules: stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: network }),
    catalogue: {} as never,
    dex: {} as never,
    chain: {} as never,
    signer: (failTransfer
      ? {
          ...signer,
          async transfer() {
            throw new Error(failTransfer);
          },
        }
      : signer) as never,
    solana: {
      stocks: {} as never,
      jupiter: {} as never,
      cluster: {} as never,
      signer: solanaCalls ? (solanaStub(solanaCalls, usdcCalls) as never) : null,
      gate: { minReserveUsd: 0, maxImpactPct: 100 },
    },
    solanaEnabled: true,
  };
}

/** A Solana RPC that says which token accounts exist, so nothing here reaches a chain. */
function solanaRpc(existing: readonly string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: unknown[] };
    const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
    if (request.method === 'getLatestBlockhash') return answer({ value: { blockhash: '11111111111111111111111111111111' } });
    if (request.method === 'getAccountInfo') {
      const address = String(request.params?.[0] ?? '');
      return answer({ value: existing.includes(address) ? { data: ['', 'base64'], executable: false, lamports: 2_039_280, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' } : null });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'unexpected call' } }), { status: 200 });
  }) as unknown as typeof fetch;
}

async function apiOn(
  network: 'sepolia' | 'mainnet',
  withSolana = false,
  existingTokenAccounts: readonly string[] = [],
  failTransfer?: string,
) {
  const directory = await mkdtemp(path.join(tmpdir(), `commerce-send-${network}-`));
  const store = new Store(path.join(directory, 'send.db'));
  const developer = await store.registerDeveloper({ name: `send-${network}`, testMode: true });
  const calls: Call[] = [];
  const solanaCalls: SolanaCall[] = [];
  const usdcCalls: UsdcCall[] = [];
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
    stocks: runtime(network, calls, withSolana ? solanaCalls : undefined, usdcCalls, failTransfer),
    solanaFetch: solanaRpc(existingTokenAccounts),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    key: developer.apiKey,
    calls,
    solanaCalls,
    usdcCalls,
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

const transfers = async (api: { base: string; key: string }, query = '') => {
  const answered = await fetch(`${api.base}/v1/stocks/transfers?user_ref=person-network${query}`, {
    headers: { 'x-api-key': api.key },
  });
  return { answered, body: (await answered.json()) as Record<string, any> };
};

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

  it('refuses a native send on Base, where only USDC moves', async () => {
    const before = api.calls.length;
    const answered = await send(api, { chain: 'base', asset: 'native', to: RECIPIENT, amount: '0.01' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'invalid_input');
    assert.match(String(body.message), /not ETH/);
    assert.equal(api.calls.length, before, 'nothing was signed');
  });

  it('refuses a Solana send when no Solana signer is configured', async () => {
    const answered = await send(api, { chain: 'solana', asset: 'native', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '0.01' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 503, JSON.stringify(body));
    assert.equal(body.error, 'rail_unavailable');
  });

  it('refuses USDC on Solana when no Solana signer is configured', async () => {
    const answered = await send(api, { chain: 'solana', asset: 'usdc', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '1' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 503, JSON.stringify(body));
    assert.equal(body.error, 'rail_unavailable');
  });

  it('still refuses an amount over the person’s cap, touching no wallet', async () => {
    const before = api.calls.length;
    const answered = await send(api, { chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '9999' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402, JSON.stringify(body));
    assert.equal(body.error, 'spend_cap');
    assert.equal(api.calls.length, before, 'nothing was signed');
  });

  it('writes the transfer down with the hash the chain witnessed', async () => {
    const { answered, body } = await transfers(api);
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.transfers.length, 1, 'one transfer left this wallet; the refusals left nothing');
    const entry = body.transfers[0];
    assert.equal(entry.chain, 'base');
    assert.equal(entry.asset, 'usdc');
    assert.equal(entry.symbol, 'USDC');
    assert.equal(entry.amount, '1.5');
    assert.equal(entry.amount_units, '1500000');
    assert.equal(entry.to, RECIPIENT);
    assert.equal(entry.network, 'sepolia');
    assert.equal(entry.outcome, 'sent');
    assert.equal(entry.tx_hash, HASH);
    assert.match(String(entry.explorer), /^https:\/\/sepolia\.basescan\.org\/tx\/0x/);
    assert.match(String(body.summary), /1\.5 USDC on base/);
  });

  it('answers only a chain it has, and asks who the log belongs to', async () => {
    const { answered, body } = await transfers(api, '&chain=tron');
    assert.equal(answered.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'invalid_input');
    const nobody = await fetch(`${api.base}/v1/stocks/transfers`, { headers: { 'x-api-key': api.key } });
    assert.equal(nobody.status, 400);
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


describe('a Solana transfer on devnet', () => {
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('sepolia', true);
  });

  after(async () => {
    await api.close();
  });

  it('signs SOL on devnet from the person’s own wallet, with no passkey', async () => {
    const answered = await send(api, {
      chain: 'solana',
      asset: 'native',
      to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      amount: '0.01',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 201, JSON.stringify(body));
    assert.equal(body.sent, true);
    assert.equal(body.network, 'sepolia');
    assert.equal(body.symbol, 'SOL');
    assert.match(String(body.explorer), /cluster=devnet/);
    const call = api.solanaCalls.at(-1);
    assert.equal(call?.cluster, 'devnet', 'a test deployment signs on devnet');
    assert.equal(call?.lamports, 10_000_000n);
    assert.equal(call?.to, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
  });

  it('still holds the person’s own cap', async () => {
    const answered = await send(api, {
      chain: 'solana',
      asset: 'native',
      to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      amount: '999',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402, JSON.stringify(body));
    assert.equal(body.error, 'spend_cap');
  });
});

describe('a USDC transfer on devnet', () => {
  const WALLET = 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP';
  const RECIPIENT_SOL = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const SOURCE_ATA = associatedTokenAddress(WALLET, SOLANA_USDC.devnet);
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('sepolia', true, [SOURCE_ATA]);
  });

  after(async () => {
    await api.close();
  });

  it('signs USDC into the recipient’s token account, creating it because it is new', async () => {
    const answered = await send(api, { chain: 'solana', asset: 'usdc', to: RECIPIENT_SOL, amount: '2.5' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 201, JSON.stringify(body));
    assert.equal(body.sent, true);
    assert.equal(body.mock, false);
    assert.equal(body.chain, 'solana');
    assert.equal(body.asset, 'usdc');
    assert.equal(body.symbol, 'USDC');
    assert.equal(body.amount, '2.5');
    assert.equal(body.created_destination, true);
    assert.match(String(body.explorer), /cluster=devnet/);

    const call = api.usdcCalls.at(-1);
    assert.equal(call?.cluster, 'devnet', 'a test deployment signs on devnet');
    assert.equal(call?.amountUnits, 2_500_000n);
    assert.equal(call?.to, RECIPIENT_SOL);
    assert.equal(call?.destinationAta, associatedTokenAddress(RECIPIENT_SOL, SOLANA_USDC.devnet));
    assert.deepEqual(call?.programs, [SPL_ASSOCIATED_PROGRAM, SPL_PROGRAM]);
  });

  it('logs it on the Solana side, with the cluster it signed on', async () => {
    const { answered, body } = await transfers(api, '&chain=solana');
    assert.equal(answered.status, 200, JSON.stringify(body));
    assert.equal(body.transfers.length, 1);
    const entry = body.transfers[0];
    assert.equal(entry.chain, 'solana');
    assert.equal(entry.asset, 'usdc');
    assert.equal(entry.amount, '2.5');
    assert.equal(entry.amount_units, '2500000');
    assert.equal(entry.tx_hash, '5'.repeat(64));
    assert.match(String(entry.explorer), /cluster=devnet/);
    assert.equal(entry.outcome, 'sent');
    // Nothing on the other chain's side of the log.
    const base = await transfers(api, '&chain=base');
    assert.equal(base.body.transfers.length, 0);
  });

  it('still holds the person’s own USDC cap', async () => {
    const answered = await send(api, { chain: 'solana', asset: 'usdc', to: RECIPIENT_SOL, amount: '999' });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 402, JSON.stringify(body));
    assert.equal(body.error, 'spend_cap');
    assert.match(String(body.message), /USDC/);
  });
});

describe('a USDC transfer from a wallet that holds none', () => {
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('sepolia', true, []);
  });

  after(async () => {
    await api.close();
  });

  it('says so instead of paying a fee for a transfer that cannot land', async () => {
    const answered = await send(api, {
      chain: 'solana',
      asset: 'usdc',
      to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      amount: '1',
    });
    const body = (await answered.json()) as Record<string, any>;
    assert.equal(answered.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'invalid_input');
    assert.match(String(body.message), /no USDC token account/);
    assert.equal(api.usdcCalls.length, 0, 'nothing was signed');
  });
});

describe('a transfer the signer refused', () => {
  let api: Awaited<ReturnType<typeof apiOn>>;

  before(async () => {
    api = await apiOn('sepolia', false, [], 'the signer refused: inactive account');
  });

  after(async () => {
    await api.close();
  });

  it('is written down with the reason and no hash, so nobody has to guess', async () => {
    const answered = await send(api, { chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '1' });
    assert.equal(answered.status, 500, JSON.stringify(await answered.json()));
    const { answered: log, body } = await transfers(api);
    assert.equal(log.status, 200, JSON.stringify(body));
    assert.equal(body.transfers.length, 1);
    const entry = body.transfers[0];
    assert.equal(entry.outcome, 'failed');
    assert.equal(entry.tx_hash, null);
    assert.equal(entry.explorer, null);
    assert.equal(entry.amount, '1');
    assert.match(String(entry.reason), /inactive account/);
    assert.match(String(body.summary), /failed: the signer refused/);
  });
});
