/**
 * Solana switched off: the product runs on Base alone.
 *
 * Every Solana path refuses with the same reason — the stock rail, the wallet,
 * the balance, a transfer, a buy, a plan and the Solana swaps — and nothing on
 * the Solana rail is called to find that out. The catalogue and the wallet
 * answers leave Solana out rather than offering an address nobody can use.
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

const BASE_TOKEN = {
  symbol: 'AAPLc',
  name: 'Apple',
  address: `0x${'a1'.repeat(20)}`,
  decimals: 18,
};

let api: { base: string; key: string; close(): Promise<void> };
let store: Store;
let developer: { id: string; apiKey: string };
/** Every Solana call the rail was asked for; it must stay empty. */
const solanaCalls: string[] = [];

function runtime(): StockRuntime {
  return {
    rules: stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia' }),
    catalogue: {
      tokens: async () => [BASE_TOKEN],
      find: async (symbol: string) => {
        if (symbol.toUpperCase() !== BASE_TOKEN.symbol.toUpperCase()) throw new Error('no such token');
        return BASE_TOKEN;
      },
      chain: async () => null,
    } as never,
    dex: {} as never,
    chain: {} as never,
    signer: {
      address: async () => `0x${'11'.repeat(20)}`,
      async walletFor(key: string) {
        return { walletId: `wallet_${key.slice(0, 12)}`, address: `0x${'11'.repeat(20)}` };
      },
    } as never,
    solana: {
      stocks: {
        stocks: async () => {
          solanaCalls.push('stocks');
          throw new Error('the Solana catalogue must not be read while Solana is off');
        },
        find: async () => {
          solanaCalls.push('find');
          throw new Error('the Solana catalogue must not be read while Solana is off');
        },
      } as never,
      jupiter: {} as never,
      cluster: {} as never,
      signer: {
        async walletFor() {
          solanaCalls.push('walletFor');
          return { walletId: 'wallet_sol', address: 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP' };
        },
      } as never,
      gate: { minReserveUsd: 0, maxImpactPct: 100 },
    },
    solanaEnabled: false,
  };
}

before(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'commerce-solana-off-'));
  store = new Store(path.join(directory, 'commerce.db'));
  developer = await store.registerDeveloper({ name: 'base only', testMode: true });
  const server = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: 'solana-off-salt-0123456789abcdef',
    approvalSecret: 'o'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000.00', 'NGN'),
      daily: parseMoney('200000.00', 'NGN'),
      weekly: parseMoney('1000000.00', 'NGN'),
      monthly: parseMoney('2000000.00', 'NGN'),
    }),
    stocks: runtime(),
    // A Privy Solana wallet is configured, and the swap routes still refuse: the
    // switch is what decides, not whether a signer happens to exist.
    privy: {
      address: async () => '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      signAndSend: async () => ({ signature: 'sig', transactionId: 'tx' }),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: developer.apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
});

after(async () => {
  await api.close();
});

async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${api.base}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': api.key, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe('Solana switched off', () => {
  it('lists only the Base stocks and says why', async () => {
    const listed = await call('/v1/stocks');
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.solana, undefined);
    assert.deepEqual(listed.body.stocks.map((stock: { symbol: string }) => stock.symbol), ['AAPLc']);
    assert.match(String(listed.body.note), /Solana is switched off/);
    assert.deepEqual(solanaCalls, []);
  });

  it('refuses the Solana catalogue by name', async () => {
    const refused = await call('/v1/stocks?chain=solana');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'merchant_unsupported');
    assert.match(String(refused.body.message), /Solana is switched off on this deployment; only Base is in use/);
    assert.deepEqual(solanaCalls, []);
  });

  it('gives the Base wallet and no Solana one', async () => {
    const wallets = await call('/v1/stocks/wallets?user_ref=person-a');
    assert.equal(wallets.status, 200, JSON.stringify(wallets.body));
    assert.equal(wallets.body.solana, null);
    assert.equal(wallets.body.base.configured, true);
    assert.match(String(wallets.body.base.address), /^0x[0-9a-f]{40}$/);
    assert.match(String(wallets.body.note), /Solana is switched off/);
    assert.deepEqual(solanaCalls, []);
  });

  it('reads the Base balance and no Solana one', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('base.org')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }), { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const balance = await call('/v1/stocks/balance?user_ref=person-a');
      assert.equal(balance.status, 200, JSON.stringify(balance.body));
      assert.equal(balance.body.solana, null);
      assert.equal(balance.body.base.chain, 'base');
      assert.equal(balance.body.base.error, null);
      assert.match(String(balance.body.note), /Solana is switched off/);
      assert.deepEqual(solanaCalls, []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses a Solana transfer, buy and plan with the same reason', async () => {
    const send = await call('/v1/stocks/send', { user_ref: 'person-a', chain: 'solana', asset: 'usdc', to: 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP', amount: '1' });
    assert.equal(send.status, 422, JSON.stringify(send.body));
    assert.match(String(send.body.message), /Solana is switched off/);

    const buy = await call('/v1/stocks/buy', { user_ref: 'person-a', chain: 'solana', symbol: 'AAPLX', amount: '2.00' });
    assert.equal(buy.status, 422, JSON.stringify(buy.body));
    assert.match(String(buy.body.message), /Solana is switched off/);

    const plan = await call('/v1/stocks/plans', { user_ref: 'person-a', chain: 'solana', symbol: 'AAPLX', amount: '2.00', frequency: 'daily' });
    assert.equal(plan.status, 422, JSON.stringify(plan.body));
    assert.match(String(plan.body.message), /Solana is switched off/);

    assert.deepEqual(solanaCalls, []);
  });

  it('refuses the Solana swaps and the SOL transfer', async () => {
    const wallet = await call('/v1/swap/wallet');
    assert.equal(wallet.status, 422, JSON.stringify(wallet.body));
    assert.match(String(wallet.body.message), /Solana is switched off/);

    const quote = await call('/v1/swap/quote', { input: 'SOL', output: 'USDC', amount: '0.05' });
    assert.equal(quote.status, 422, JSON.stringify(quote.body));
    assert.match(String(quote.body.message), /Solana is switched off/);

    const prepare = await call('/v1/swap/prepare', { input: 'SOL', output: 'USDC', amount: '0.05', mode: 'agent' });
    assert.equal(prepare.status, 422, JSON.stringify(prepare.body));

    const transfer = await call('/v1/transfer/prepare', { network: 'devnet', to: 'DenyS4NrxEpDQKa3VfpJ1Gig6LMhJ2kWSngmzzqDZPEP', amount: '0.01' });
    assert.equal(transfer.status, 422, JSON.stringify(transfer.body));
    assert.match(String(transfer.body.message), /Solana is switched off/);

    const page = await fetch(`${api.base}/swap?t=whatever`);
    assert.equal(page.status, 410);
  });
});
