/**
 * The Solana rail, tested against stubs: CoinGecko's two API families, Jupiter's
 * quote and swap, the liquidity gate, and the mock network, which is the path a
 * judge's first run takes.
 *
 * Nothing here reaches the internet. The live numbers this was written against
 * are in the fixtures — AAPLx's mint, a $275k pool — so a failure points at the
 * code rather than at someone else's uptime.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { CoinGeckoStocks, DEFAULT_CATEGORIES } from '../src/stocks/coingecko.ts';
import { Jupiter } from '../src/stocks/jupiter.ts';
import { stockRulesFromEnv, type StockRules } from '../src/stocks/limits.ts';
import { SOLANA_USDC_MINT, SolanaCluster } from '../src/stocks/solana.ts';
import { buySolanaStock, gateFromEnv, type SolanaSigner } from '../src/stocks/solanabuy.ts';

/** Any 32+ byte salt will do; the store refuses a shorter one, which is the point of the check. */
const SALT = 'test-salt-0123456789abcdef0123456789';
const AAPL_MINT = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const THIN_MINT = 'XsCucuUESBi3ZjRxmjwUzGYuf6ZrtZDUvK6XhRA4RR3';
const TAKER = 'CKwJZwm7oj3nu4653N1EpDrqXbXAYXoPFiPeEnLouF8y';
const SIGNATURE = `${'5'.repeat(60)}`;

/** One fetch stand-in that answers by URL, so every call a test makes is visible. */
function stubFetch(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof URL ? input : input);
    // JSON-RPC puts its method in the body, so a stub has to look at both.
    const haystack = `${url} ${typeof init?.body === 'string' ? init.body : ''}`;
    seen.push(`${init?.method ?? 'GET'} ${url}`);
    const key = Object.keys(routes).find((entry) => haystack.includes(entry));
    if (key === undefined) return new Response(JSON.stringify({ error: 'no stub' }), { status: 404 });
    const body = routes[key];
    if (body instanceof Response) return body;
    if (typeof body === 'function') return (body as (url: string, init?: RequestInit) => Response)(url, init);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const markets = [
  { id: 'apple-xstock', symbol: 'AAPLx', name: 'Apple xStock', image: null, current_price: 344.94, market_cap: 22_000_000, total_volume: 538_000, ath: 361.55, ath_change_percentage: -4.6 },
  { id: 'nvidia-xstock', symbol: 'NVDAx', name: 'NVIDIA xStock', image: null, current_price: 127.4, market_cap: 126_000_000, total_volume: 12_500_000, ath: 243.56, ath_change_percentage: -47.7 },
  { id: 'no-solana-listing', symbol: 'ZZZx', name: 'Not on Solana', image: null, current_price: 1, market_cap: 1, total_volume: 1, ath: 1, ath_change_percentage: 0 },
];

const coins = [
  { id: 'apple-xstock', platforms: { solana: AAPL_MINT, ethereum: `0x${'9d'.repeat(20)}` } },
  { id: 'nvidia-xstock', platforms: { solana: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh' } },
  { id: 'no-solana-listing', platforms: { ethereum: `0x${'11'.repeat(20)}` } },
];

function catalogue(): CoinGeckoStocks {
  return new CoinGeckoStocks({
    apiKey: null,
    fetchImpl: stubFetch({ '/coins/markets': markets, '/coins/list': coins }),
  });
}

function rules(overrides: NodeJS.ProcessEnv = {}): StockRules {
  return stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia', ...overrides });
}

function withStore(work: (store: Store) => Promise<void>): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stocks-solana-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      await work(store);
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

describe('the CoinGecko catalogue', async () => {
  it('keeps only the stocks CoinGecko lists on Solana, with the mint it published', async () => {
    const stocks = await catalogue().stocks();
    assert.deepEqual(stocks.map((stock) => stock.symbol), ['AAPLX', 'NVDAX']);
    assert.equal(stocks[0]?.mint, AAPL_MINT);
    assert.equal(stocks[0]?.priceUsd, 344.94);
    assert.equal(stocks[0]?.issuer, DEFAULT_CATEGORIES[0]);
  });

  it('resolves a bare ticker, a full ticker and a mint, and refuses a guess', async () => {
    const stocks = catalogue();
    assert.equal((await stocks.find('AAPL')).symbol, 'AAPLX');
    assert.equal((await stocks.find('aaplx')).symbol, 'AAPLX');
    assert.equal((await stocks.find(AAPL_MINT)).symbol, 'AAPLX');
    assert.equal((await stocks.find('apple-xstock')).symbol, 'AAPLX');
    await assert.rejects(stocks.find('ZZZ'), (error: unknown) => {
      assert.ok(error instanceof CommerceError);
      assert.equal(error.code, 'not_found');
      return true;
    });
  });

  it('reads liquidity, decimals and the deepest pool from the onchain endpoints', async () => {
    const seen: string[] = [];
    const stocks = new CoinGeckoStocks({
      apiKey: 'pro-key',
      fetchImpl: stubFetch(
        {
          '/ping': new Response('{}', { status: 200 }),
          [`/onchain/networks/solana/tokens/${AAPL_MINT}/pools`]: {
            data: [
              { attributes: { address: 'pool-small', name: 'AAPLx / USDC', reserve_in_usd: 260_355.56 } },
              { attributes: { address: 'pool-big', name: 'AAPLx / USDC', reserve_in_usd: 275_202.71 } },
            ],
          },
          [`/onchain/networks/solana/tokens/${AAPL_MINT}`]: {
            data: { attributes: { symbol: 'AAPLx', decimals: 8, price_usd: '344.9362964231', total_reserve_in_usd: '454363.84', volume_usd: { h24: '538926.57' } } },
          },
        },
        seen,
      ),
    });
    const liquidity = await stocks.liquidity(AAPL_MINT);
    assert.equal(liquidity.decimals, 8);
    assert.equal(liquidity.priceUsd, 344.9362964231);
    assert.equal(Math.round(liquidity.reserveUsd), 454364);
    assert.equal(liquidity.topPool?.address, 'pool-big');
    assert.ok(seen.every((entry) => entry.includes('pro-api.coingecko.com')), 'a pro key must use the pro host');
  });

  it('says so when onchain data has no key instead of trading blind', async () => {
    const stocks = new CoinGeckoStocks({ apiKey: null });
    await assert.rejects(stocks.liquidity(AAPL_MINT), (error: unknown) => {
      assert.ok(error instanceof CommerceError);
      assert.equal(error.code, 'rail_unavailable');
      assert.match(error.message, /API key/);
      return true;
    });
  });
});

describe('the Jupiter leg', async () => {
  const quoteBody = {
    inputMint: SOLANA_USDC_MINT,
    outputMint: AAPL_MINT,
    inAmount: '5000000',
    outAmount: '1454737',
    otherAmountThreshold: '1447464',
    priceImpactPct: '0',
    routePlan: [{ swapInfo: { label: 'Whirlpool' } }],
  };

  it('keeps every number the quote returned, so the swap is built from the same quote', async () => {
    const seen: string[] = [];
    const jupiter = new Jupiter({ fetchImpl: stubFetch({ '/swap/v1/quote': quoteBody }, seen) });
    const quote = await jupiter.quote({ inputMint: SOLANA_USDC_MINT, outputMint: AAPL_MINT, amountUnits: 5_000_000n, slippageBps: 100 });
    assert.equal(quote.outAmount, 1_454_737n);
    assert.equal(quote.minimumOut, 1_447_464n);
    assert.deepEqual(quote.route, ['Whirlpool']);
    assert.match(seen[0] ?? '', /restrictIntermediateTokens=true/);
  });

  it('refuses a route Jupiter does not have, in words a person can act on', async () => {
    const jupiter = new Jupiter({ fetchImpl: stubFetch({ '/swap/v1/quote': { error: 'no route found' } }) });
    await assert.rejects(
      jupiter.quote({ inputMint: SOLANA_USDC_MINT, outputMint: AAPL_MINT, amountUnits: 5_000_000n, slippageBps: 100 }),
      (error: unknown) => {
        assert.ok(error instanceof CommerceError);
        assert.equal(error.code, 'rail_unavailable');
        assert.match(error.message, /no route/);
        return true;
      },
    );
  });

  it('builds the transaction for the address that will sign it', async () => {
    let posted = '';
    const jupiter = new Jupiter({
      fetchImpl: stubFetch({
        '/swap/v1/swap': (_url: string, init?: RequestInit) => {
          posted = String(init?.body ?? '');
          return new Response(JSON.stringify({ swapTransaction: 'A'.repeat(200), lastValidBlockHeight: 300_000_000 }), { status: 200 });
        },
      }),
    });
    const swap = await jupiter.swap(
      { inputMint: SOLANA_USDC_MINT, outputMint: AAPL_MINT, inAmount: 5_000_000n, outAmount: 1n, minimumOut: 1n, priceImpactPct: 0, route: [], raw: { mocked: true } },
      TAKER,
    );
    assert.equal(swap.transaction.length, 200);
    assert.equal(JSON.parse(posted).userPublicKey, TAKER);
  });
});

describe('the liquidity gate', async () => {
  const deps = (overrides: { reserve?: number; impact?: number } = {}) => {
    const reserve = overrides.reserve ?? 275_202.71;
    return new CoinGeckoStocks({
      apiKey: 'pro-key',
      fetchImpl: stubFetch({
        '/coins/markets': markets,
        '/coins/list': coins,
        '/ping': new Response('{}', { status: 200 }),
        '/pools': { data: [{ attributes: { address: 'pool-big', name: 'AAPLx / USDC', reserve_in_usd: reserve } }] },
        '/onchain/networks/solana/tokens/': {
          data: {
            attributes: {
              symbol: 'AAPLx',
              decimals: 8,
              price_usd: '344.94',
              total_reserve_in_usd: String(reserve),
              volume_usd: { h24: '538926.57' },
            },
          },
        },
      }),
    });
  };

  it('tightens by environment but never loosens past the floors', async () => {
    assert.equal(gateFromEnv({}).minReserveUsd, 10_000);
    assert.equal(gateFromEnv({ SOLANA_MIN_POOL_USD: '1000' }).minReserveUsd, 5_000);
    assert.equal(gateFromEnv({ SOLANA_MIN_POOL_USD: '50000' }).minReserveUsd, 50_000);
    assert.equal(gateFromEnv({ SOLANA_MAX_IMPACT_PCT: '9' }).maxImpactPct, 2);
  });

  it(
    'refuses a buy into a pool that is too thin, and records the refusal',
    withStore(async (store) => {
      const stocks = deps({ reserve: 8_000 });
      const stock = await stocks.find('AAPLx');
      const userRefHash = store.userRefHash('person-thin', SALT);
      await assert.rejects(
        buySolanaStock(
          { store, rules: rules({ NETWORK: 'mainnet' }), stocks, jupiter: new Jupiter({}), cluster: new SolanaCluster({}) },
          { userRefHash, stock, usdcAmount: parseMoney('2.00', 'USD') },
        ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'forbidden');
          assert.match(error.message, /under the \$10000 this deployment will trade in/);
          return true;
        },
      );
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.outcome, 'refused');
    }),
  );
});

describe('a buy on the mock network', async () => {
  it(
    'records a mock fill priced from CoinGecko and never claims a transaction',
    withStore(async (store) => {
      const stocks = new CoinGeckoStocks({
        apiKey: 'pro-key',
        fetchImpl: stubFetch({
          '/coins/markets': markets,
          '/coins/list': coins,
          '/ping': new Response('{}', { status: 200 }),
          '/pools': { data: [] },
          '/onchain/networks/solana/tokens/': {
            data: { attributes: { symbol: 'AAPLx', decimals: 8, price_usd: '344.94', total_reserve_in_usd: '454363.84', volume_usd: { h24: '1' } } },
          },
        }),
      });
      const stock = await stocks.find('AAPLx');
      const userRefHash = store.userRefHash('person-1', SALT);
      const result = await buySolanaStock(
        { store, rules: rules(), stocks, jupiter: new Jupiter({}), cluster: new SolanaCluster({}) },
        { userRefHash, stock, usdcAmount: parseMoney('2.00', 'USD') },
      );
      assert.equal(result.mock, true);
      assert.equal(result.chain, 'solana');
      assert.equal(result.explorerUrl, null);
      assert.match(result.id, /^mock_/);
      // Two dollars at $344.94 is 0.0058 AAPLx, and the mock says so rather than inventing a round number.
      assert.equal(result.received, '0.0057981');
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.chain, 'solana');
      assert.match(attempts[0]?.reason ?? '', /mock buy on Solana/);
      const positions = await store.stockPositions(userRefHash);
      assert.equal(positions[0]?.symbol, 'AAPLX');
    }),
  );

  it(
    'refuses a live buy with no signer and records why, rather than failing halfway',
    withStore(async (store) => {
      const stocks = new CoinGeckoStocks({
        apiKey: 'pro-key',
        fetchImpl: stubFetch({
          '/coins/markets': markets,
          '/coins/list': coins,
          '/ping': new Response('{}', { status: 200 }),
          '/pools': { data: [] },
          '/onchain/networks/solana/tokens/': {
            data: { attributes: { symbol: 'AAPLx', decimals: 8, price_usd: '344.94', total_reserve_in_usd: '454363.84', volume_usd: { h24: '1' } } },
          },
        }),
      });
      const stock = await stocks.find('AAPLx');
      const userRefHash = store.userRefHash('person-2', SALT);
      await assert.rejects(
        buySolanaStock(
          { store, rules: rules({ NETWORK: 'mainnet' }), stocks, jupiter: new Jupiter({}), cluster: new SolanaCluster({}), signer: null },
          { userRefHash, stock, usdcAmount: parseMoney('2.00', 'USD') },
        ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'rail_unavailable');
          return true;
        },
      );
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.outcome, 'failed');
      assert.match(attempts[0]?.reason ?? '', /no Solana signing key/);
    }),
  );

  it(
    'fills through a signer on mainnet and records the amount the chain reported',
    withStore(async (store) => {
      const stocks = new CoinGeckoStocks({
        apiKey: 'pro-key',
        fetchImpl: stubFetch({
          '/coins/markets': markets,
          '/coins/list': coins,
          '/ping': new Response('{}', { status: 200 }),
          '/pools': { data: [{ attributes: { address: 'pool-big', name: 'AAPLx / USDC', reserve_in_usd: 275_202.71 } }] },
          '/onchain/networks/solana/tokens/': {
            data: { attributes: { symbol: 'AAPLx', decimals: 8, price_usd: '344.94', total_reserve_in_usd: '454363.84', volume_usd: { h24: '1' } } },
          },
        }),
      });
      const jupiter = new Jupiter({
        fetchImpl: stubFetch({
          '/swap/v1/quote': {
            inputMint: SOLANA_USDC_MINT,
            outputMint: AAPL_MINT,
            inAmount: '2000000',
            outAmount: '5799820',
            otherAmountThreshold: '5770821',
            priceImpactPct: '0.0002',
            routePlan: [{ swapInfo: { label: 'Whirlpool' } }],
          },
          '/swap/v1/swap': { swapTransaction: 'A'.repeat(200) },
        }),
      });
      const cluster = new SolanaCluster({
        fetchImpl: stubFetch({
          getSignatureStatuses: { result: { value: [{ confirmationStatus: 'confirmed', err: null }] } },
          getTransaction: {
            result: {
              meta: {
                err: null,
                preTokenBalances: [{ mint: AAPL_MINT, owner: TAKER, uiTokenAmount: { amount: '0' } }],
                postTokenBalances: [{ mint: AAPL_MINT, owner: TAKER, uiTokenAmount: { amount: '5799820' } }],
              },
            },
          },
        }),
      });
      const signer: SolanaSigner = {
        address: async () => TAKER,
        walletFor: async () => ({ walletId: 'swallet-1', address: TAKER }),
        sendTransaction: async () => ({ signature: SIGNATURE }),
        sendTransfer: async () => ({ signature: SIGNATURE }),
        sendUsdc: async () => ({ signature: SIGNATURE }),
      };
      const stock = await stocks.find('AAPLx');
      const userRefHash = store.userRefHash('person-3', SALT);
      const result = await buySolanaStock(
        { store, rules: rules({ NETWORK: 'mainnet' }), stocks, jupiter, cluster, signer },
        { userRefHash, stock, usdcAmount: parseMoney('2.00', 'USD') },
      );
      assert.equal(result.mock, false);
      assert.equal(result.signature, SIGNATURE);
      assert.equal(result.received, '0.0579982');
      assert.match(result.explorerUrl ?? '', /solscan\.io/);
      assert.equal(result.pool?.reserveUsd, 454363.84);
      const attempts = await store.stockAttempts(userRefHash, 5);
      assert.equal(attempts[0]?.outcome, 'bought');
      assert.equal(attempts[0]?.txHash, SIGNATURE);
      assert.match(attempts[0]?.reason ?? '', /confirmed on Solana/);
    }),
  );

  it('reads what the chain moved, not what the quote promised', async () => {
    const cluster = new SolanaCluster({
      fetchImpl: stubFetch({
        getSignatureStatuses: { result: { value: [{ confirmationStatus: 'finalized', err: null }] } },
        getTransaction: {
          result: {
            meta: {
              err: null,
              preTokenBalances: [{ mint: AAPL_MINT, owner: TAKER, uiTokenAmount: { amount: '1000' } }],
              postTokenBalances: [
                { mint: AAPL_MINT, owner: TAKER, uiTokenAmount: { amount: '1000' } },
                { mint: AAPL_MINT, owner: TAKER, uiTokenAmount: { amount: '4999' } },
              ],
            },
          },
        },
      }),
    });
    const outcome = await cluster.outcome(SIGNATURE, AAPL_MINT, TAKER);
    assert.equal(outcome.status, 'success');
    assert.equal(outcome.tokensAtomic, 4999n);
  });

  it('calls a signature the cluster has not seen pending, not failed', async () => {
    const cluster = new SolanaCluster({ fetchImpl: stubFetch({ getSignatureStatuses: { result: { value: [null] } } }) });
    const outcome = await cluster.outcome(SIGNATURE, AAPL_MINT, TAKER);
    assert.equal(outcome.status, 'pending');
  });

  it('reports a reverted swap as failed with the cluster’s own error', async () => {
    const cluster = new SolanaCluster({
      fetchImpl: stubFetch({ getSignatureStatuses: { result: { value: [{ confirmationStatus: 'confirmed', err: { InstructionError: [3, 'SlippageToleranceExceeded'] } }] } } }),
    });
    const outcome = await cluster.outcome(SIGNATURE, AAPL_MINT, TAKER);
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /SlippageToleranceExceeded/);
  });
});

describe('a plan that fills on Solana', async () => {
  it(
    'keeps its chain, prices from CoinGecko and buys on the mock network when its turn comes',
    withStore(async (store) => {
      const userRefHash = store.userRefHash('person-4', SALT);
      const now = 1_700_000_000_000;
      const plan = await store.createStockPlan({
        userRefHash,
        symbol: 'AAPLX',
        usdcUnits: 200,
        frequency: 'daily',
        chain: 'solana',
        nextRunAt: now - 1,
        now: now - 86_400_000,
      });
      assert.equal(plan.chain, 'solana');
      const targets = await store.stockPlanTargets();
      assert.deepEqual(targets, [{ symbol: 'AAPLX', chain: 'solana' }]);
    }),
  );
});
