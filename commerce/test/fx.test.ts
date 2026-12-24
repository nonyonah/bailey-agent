/**
 * The naira-per-dollar rate comes from the market, not from a constant.
 *
 * It is read from CoinGecko's USDC/NGN pair, cached for a few minutes, and falls
 * back to the last rate read — then to the pinned value — when the market cannot
 * be reached. A broken feed must never make the rate zero or absurd.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FixedRate, MarketRate, fxTtlMs, pinnedRate } from '../src/core/fx.ts';
import { CoinGeckoStocks } from '../src/stocks/coingecko.ts';

describe('the market rate', async () => {
  it('reads the market once and serves the cached rate inside the window', async () => {
    let reads = 0;
    let now = 1_000_000;
    const rate = new MarketRate({
      read: async () => {
        reads += 1;
        return 1_396.86;
      },
      fallback: 1_600,
      ttlMs: 60_000,
      now: () => now,
    });
    assert.equal(await rate.ngnPerUsd(), 1_396.86);
    now += 30_000;
    assert.equal(await rate.ngnPerUsd(), 1_396.86);
    assert.equal(reads, 1);
    // Past the window it reads again, so a moving market is followed.
    now += 31_000;
    assert.equal(await rate.ngnPerUsd(), 1_396.86);
    assert.equal(reads, 2);
    assert.equal(rate.last(), 1_396.86);
  });

  it('keeps the last rate when the market cannot be read', async () => {
    let now = 0;
    let fail = false;
    const rate = new MarketRate({
      read: async () => {
        if (fail) throw new Error('CoinGecko is unreachable');
        return 1_500;
      },
      fallback: 1_600,
      ttlMs: 1_000,
      now: () => now,
    });
    assert.equal(await rate.ngnPerUsd(), 1_500);
    fail = true;
    now += 2_000;
    // A stale rate is better than the pinned one once a real rate has been seen.
    assert.equal(await rate.ngnPerUsd(), 1_500);
    assert.equal(rate.last(), 1_500);
  });

  it('falls back to the pinned rate before any read has succeeded', async () => {
    const rate = new MarketRate({
      read: async () => {
        throw new Error('down');
      },
      fallback: 1_600,
    });
    assert.equal(await rate.ngnPerUsd(), 1_600);
    assert.equal(rate.last(), 1_600);
  });

  it('refuses a rate outside the sane band rather than converting at it', async () => {
    for (const broken of [0, -5, 1, 10_000_000, Number.NaN]) {
      const rate = new MarketRate({ read: async () => broken, fallback: 1_600 });
      assert.equal(await rate.ngnPerUsd(), 1_600, String(broken));
    }
  });

  it('shares one read across concurrent callers', async () => {
    let reads = 0;
    const rate = new MarketRate({
      read: async () => {
        reads += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return 1_400;
      },
      fallback: 1_600,
    });
    const [a, b, c] = await Promise.all([rate.ngnPerUsd(), rate.ngnPerUsd(), rate.ngnPerUsd()]);
    assert.deepEqual([a, b, c], [1_400, 1_400, 1_400]);
    assert.equal(reads, 1);
  });

  it('pins a rate for tests and for a deployment that sets one', async () => {
    const fixed = new FixedRate(1_600);
    assert.equal(await fixed.ngnPerUsd(), 1_600);
    assert.equal(fixed.last(), 1_600);
    assert.throws(() => new FixedRate(0), /positive naira-per-dollar rate/);
    assert.equal(pinnedRate({ COMMERCE_NGN_PER_USD: '1750' }), 1_750);
    assert.equal(pinnedRate({}), 1_600);
    assert.equal(pinnedRate({ COMMERCE_NGN_PER_USD: 'nonsense' }), 1_600);
  });

  it('says where the rate came from and why the last read failed', async () => {
    let now = 1_000_000;
    let fail = false;
    const rate = new MarketRate({
      read: async () => {
        if (fail) throw new Error('CoinGecko answered HTTP 401 for /simple/price');
        return 1_398.4;
      },
      fallback: 1_600,
      ttlMs: 60_000,
      now: () => now,
    });
    assert.deepEqual(rate.status(), { rate: 1_600, source: 'fallback', at: null, age_seconds: null, error: null });
    await rate.ngnPerUsd();
    assert.equal(rate.status().source, 'market');
    assert.equal(rate.status().rate, 1_398.4);
    assert.equal(rate.status().error, null);
    fail = true;
    now += 120_000;
    await rate.ngnPerUsd();
    const stale = rate.status();
    assert.equal(stale.source, 'last');
    assert.equal(stale.rate, 1_398.4);
    assert.equal(stale.age_seconds, 120);
    assert.match(String(stale.error), /HTTP 401/);
  });

  it('keeps the cache window sane whatever the environment says', async () => {
    assert.equal(fxTtlMs({}), 300_000);
    assert.equal(fxTtlMs({ COMMERCE_FX_TTL_SECONDS: '60' }), 60_000);
    assert.equal(fxTtlMs({ COMMERCE_FX_TTL_SECONDS: '1' }), 30_000);
    assert.equal(fxTtlMs({ COMMERCE_FX_TTL_SECONDS: '99999999' }), 86_400_000);
    assert.equal(fxTtlMs({ COMMERCE_FX_TTL_SECONDS: 'soon' }), 300_000);
  });
});

describe('CoinGecko as the market read', async () => {
  it('reads the naira price of a dollar from the USDC pair', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      return new Response(JSON.stringify({ 'usd-coin': { ngn: 1_396.86 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const coingecko = new CoinGeckoStocks({ apiKey: '', fetchImpl });
    assert.equal(await coingecko.usdNgn(), 1_396.86);
    assert.match(seen[0] ?? '', /\/simple\/price\?ids=usd-coin&vs_currencies=ngn$/);
  });

  it('finds the pro host again after a ping that timed out, instead of failing every read', async () => {
    const seen: Array<{ url: string; key: string | null }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seen.push({ url, key: headers.get('x-cg-pro-api-key') ?? headers.get('x-cg-demo-api-key') });
      if (url === 'https://pro-api.coingecko.com/api/v3/ping') throw new Error('the ping timed out');
      if (url.startsWith('https://api.coingecko.com/')) {
        return new Response(JSON.stringify({ error_code: 10010, status: { error_message: 'use the pro host' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ 'usd-coin': { ngn: 1_398.41 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const coingecko = new CoinGeckoStocks({ apiKey: 'pro-key', fetchImpl });
    assert.equal(await coingecko.usdNgn(), 1_398.41);
    assert.equal(seen.filter((entry) => entry.url === 'https://pro-api.coingecko.com/api/v3/ping').length, 1, 'the ping is asked once');
    const answered = seen.find((entry) => entry.url.startsWith('https://pro-api.coingecko.com/api/v3/simple/price'));
    assert.equal(answered?.key, 'pro-key', 'the pro key reaches the pro host');
  });

  it('refuses an answer with no naira price in it', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ 'usd-coin': {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    const coingecko = new CoinGeckoStocks({ apiKey: '', fetchImpl });
    await assert.rejects(() => coingecko.usdNgn(), /no naira price for the dollar/);
  });
});
