/**
 * The Base rail's own buy, on the mock network.
 *
 * Two things matter here: a fill says which chain filled it, so a client feeding
 * both rails never has to remember what it asked for, and a refusal is written
 * down before it is thrown, so "why didn't it buy?" has an answer.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import type { StockToken } from '../src/stocks/api.ts';
import { buyStock } from '../src/stocks/buy.ts';
import type { ChainReader } from '../src/stocks/chain.ts';
import type { StockDex } from '../src/stocks/dex.ts';
import { stockRulesFromEnv, type StockRules } from '../src/stocks/limits.ts';

const SALT = 'test-salt-0123456789abcdef0123456789';
const TOKEN: StockToken = { symbol: 'AAPLc', name: 'Apple Inc.', address: `0x${'b2'.repeat(20)}`, decimals: 18, iconUrl: null };

const never = async (): Promise<never> => {
  throw new Error('the mock network must never reach a venue or a chain');
};
const dex: StockDex = { quote: never };
const chain: ChainReader = { allowance: never, status: never };

function rules(overrides: NodeJS.ProcessEnv = {}): StockRules {
  return stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia', ...overrides });
}

async function withStore(work: (store: Store) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), 'stocks-buy-'));
  const store = new Store(path.join(directory, 'commerce.db'));
  try {
    await work(store);
  } finally {
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('a mock buy on Base', async () => {
  it('fills at one token per USDC and names its chain', async () => {
    await withStore(async (store) => {
      const userRefHash = store.userRefHash('person-base', SALT);
      const result = await buyStock(
        { store, rules: rules(), dex, chain, signer: null },
        { userRefHash, token: TOKEN, usdcAmount: parseMoney('2.00', 'USD') },
      );
      assert.equal(result.chain, 'base');
      assert.equal(result.mock, true);
      assert.equal(result.network, 'sepolia');
      assert.equal(result.received, '2');
      assert.equal(result.explorerUrl, null);
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.chain, 'base');
      assert.match(attempts[0]?.reason ?? '', /1 token per USDC/);
    });
  });

  it('records the refusal before it throws, so the reason survives the request', async () => {
    await withStore(async (store) => {
      const userRefHash = store.userRefHash('person-base-2', SALT);
      await assert.rejects(
        buyStock(
          { store, rules: rules(), dex, chain, signer: null },
          // Above the 2.00 per-buy limit but below the 5.00 operator ceiling, so the refusal names the limit a person can change.
          { userRefHash, token: TOKEN, usdcAmount: parseMoney('3.00', 'USD') },
        ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'spend_cap');
          return true;
        },
      );
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.outcome, 'refused');
      assert.equal(attempts[0]?.chain, 'base');
      assert.match(attempts[0]?.reason ?? '', /at most 2\.00 USDC at a time/);
    });
  });

  it('does not touch the database when the switch is off', async () => {
    await withStore(async (store) => {
      const userRefHash = store.userRefHash('person-base-3', SALT);
      await assert.rejects(
        buyStock(
          { store, rules: rules({ STOCKS_ENABLED: 'false' }), dex, chain, signer: null },
          { userRefHash, token: TOKEN, usdcAmount: parseMoney('1.00', 'USD') },
        ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'forbidden');
          return true;
        },
      );
      assert.equal((await store.stockAttempts(userRefHash, 5)).length, 1);
    });
  });
});

describe('who signs a live buy', async () => {
  const mainnet = () => rules({ NETWORK: 'mainnet', STOCKS_ENABLED: 'true' });
  const venueDex: StockDex = {
    async quote() {
      return {
        approvalTarget: null,
        amountInUnits: 2_000_000n,
        amountOutUnits: 2_000_000_000_000_000_000n,
        minimumOutUnits: 2_000_000_000_000_000_000n,
        call: { to: `0x${'11'.repeat(20)}`, data: '0x', value: '0x0' },
        source: 'kyberswap' as const,
      };
    },
  };
  const venueChain: ChainReader = {
    async allowance() {
      return 10n ** 30n;
    },
    async status() {
      return 'success' as const;
    },
  };

  /** A signer that records what it was asked for, and hands out one wallet per key. */
  function recorder() {
    const created: string[] = [];
    const sends: Array<{ walletId: string; to: string }> = [];
    return {
      created,
      sends,
      signer: {
        address: async () => `0x${'00'.repeat(20)}`,
        async walletFor(key: string) {
          created.push(key);
          const n = created.length;
          return { walletId: `wallet-${n}-${key.slice(-4)}`, address: `0x${String(n).repeat(40).slice(0, 40)}` };
        },
        async send(call: { to: string }, walletId: string) {
          sends.push({ walletId, to: call.to });
          return { hash: `0x${'ab'.repeat(32)}` };
        },
        async transfer() {
          throw new Error('a stock buy never transfers');
        },
      },
    };
  }

  it('gives each person their own wallet, and signs from it', async () => {
    await withStore(async (store) => {
      const recorded = recorder();
      const one = store.userRefHash('person-one', SALT);
      const two = store.userRefHash('person-two', SALT);
      const deps = { store, rules: mainnet(), dex: venueDex, chain: venueChain, signer: recorded.signer };

      const first = await buyStock(deps, { userRefHash: one, token: TOKEN, usdcAmount: parseMoney('2.00', 'USD') });
      const second = await buyStock(deps, { userRefHash: two, token: TOKEN, usdcAmount: parseMoney('2.00', 'USD') });

      assert.equal(recorded.created.length, 2, 'one create per person');
      assert.notEqual(await store.stockWallet(one, 'base').then((w) => w?.address), await store.stockWallet(two, 'base').then((w) => w?.address));
      assert.notEqual(recorded.sends[0]?.walletId, recorded.sends[1]?.walletId);
      assert.ok(first.txHash && second.txHash);
    });
  });

  it('reuses the wallet a person already has instead of making another', async () => {
    await withStore(async (store) => {
      const recorded = recorder();
      const one = store.userRefHash('person-one', SALT);
      const deps = { store, rules: mainnet(), dex: venueDex, chain: venueChain, signer: recorded.signer };

      await buyStock(deps, { userRefHash: one, token: TOKEN, usdcAmount: parseMoney('2.00', 'USD') });
      await buyStock(deps, { userRefHash: one, token: TOKEN, usdcAmount: parseMoney('2.00', 'USD') });

      assert.equal(recorded.created.length, 1, 'created once');
      assert.equal(recorded.sends.length, 2);
      assert.equal(recorded.sends[0]?.walletId, recorded.sends[1]?.walletId);
    });
  });

  it('keeps the first wallet a person is given when two requests race', async () => {
    await withStore(async (store) => {
      const one = store.userRefHash('person-race', SALT);
      const [a, b] = await Promise.all([
        store.saveStockWallet({ userRefHash: one, chain: 'base', walletId: 'wallet-first-1', address: `0x${'aa'.repeat(20)}` }),
        store.saveStockWallet({ userRefHash: one, chain: 'base', walletId: 'wallet-second', address: `0x${'bb'.repeat(20)}` }),
      ]);
      assert.equal(a.walletId, b.walletId);
      assert.equal((await store.stockWallet(one, 'base'))?.walletId, a.walletId);
    });
  });
});
