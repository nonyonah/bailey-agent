/**
 * Limits that belong to the person, not the deployment.
 *
 * The deployment's numbers are where someone starts. Once they move a slider,
 * their numbers are what a buy and a transfer are measured against, and the
 * slider's own top is the only thing that can stop them — so that top is checked
 * here, on the server, not only in the page.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceError } from '../src/core/errors.ts';
import { Store } from '../src/core/store.ts';
import { stockRulesFromEnv, type StockRules } from '../src/stocks/limits.ts';
import {
  LIMIT_CEILINGS,
  defaultPersonLimits,
  limitFields,
  readPersonLimits,
  rulesForPerson,
  sendCaps,
} from '../src/stocks/personlimits.ts';
import { validateSend } from '../src/stocks/walletops.ts';
import { limitsClosed, limitsLink, limitsPage, readLimitsLink } from '../src/api/limitspage.ts';

const SALT = 'test-salt-0123456789abcdef0123456789';
const SECRET = 'l'.repeat(40);
const RECIPIENT = `0x${'b7'.repeat(20)}`;
const HASH = `u_${'a'.repeat(22)}`;

function rules(overrides: NodeJS.ProcessEnv = {}): StockRules {
  return stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia', ...overrides });
}

const everything = (fields: ReturnType<typeof limitFields>, value: string): Record<string, string> =>
  Object.fromEntries(fields.map((field) => [field.key, value]));

describe('where a person starts', () => {
  it('starts at the deployment numbers and says nobody has chosen yet', () => {
    const limits = defaultPersonLimits(rules({ STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' }));
    assert.deepEqual(limits, {
      buy_per_usd: '2.00',
      buy_weekly_usd: '10.00',
      send_usdc: '25',
      send_eth: '0.05',
      send_sol: '0.05',
      updated_at: null,
    });
  });

  it('never offers a per-buy slider past the operator’s own ceiling', () => {
    const fields = limitFields(rules({ MAX_MAINNET_USD_PER_BUY: '5' }));
    const buy = fields.find((field) => field.key === 'buy_per_usd');
    assert.equal(buy?.ceiling, '5.00');
    const wide = limitFields(rules({ MAX_MAINNET_USD_PER_BUY: '999' }));
    assert.equal(wide.find((field) => field.key === 'buy_per_usd')?.ceiling, LIMIT_CEILINGS.buy_per_usd);
  });
});

describe('reading what a person set', () => {
  it('takes numbers from inside the sliders', () => {
    const base = rules();
    const wanted = readPersonLimits(
      { buy_per_usd: '3', buy_weekly_usd: '20', send_usdc: '10', send_eth: '0.02', send_sol: '0.1' },
      base,
    );
    assert.equal(wanted.buy_per_usd, '3.00');
    assert.equal(wanted.buy_weekly_usd, '20.00');
    assert.equal(wanted.send_usdc, '10.00');
    assert.equal(wanted.send_eth, '0.02');
    assert.equal(wanted.send_sol, '0.1');
    assert.equal(wanted.updated_at, null);
  });

  it('refuses a number above the slider, naming the most this deployment will move', () => {
    const wanted = { buy_per_usd: '3', buy_weekly_usd: '20', send_usdc: '10', send_eth: '0.02', send_sol: '0.1' };
    assert.throws(
      () => readPersonLimits({ ...wanted, send_usdc: '1000' }, rules()),
      /cannot be higher than 250 USDC/,
    );
    assert.throws(() => readPersonLimits({ ...wanted, send_sol: '9' }, rules()), /cannot be higher than 2 SOL/);
  });

  it('refuses a number no one could use', () => {
    const wanted = { buy_per_usd: '3', buy_weekly_usd: '20', send_usdc: '10', send_eth: '0.02', send_sol: '0.1' };
    for (const bad of ['', '0', '-1', 'abc', '1e3', ' 3', '0.0000001']) {
      assert.throws(() => readPersonLimits({ ...wanted, send_eth: bad }, rules()), CommerceError, bad);
    }
    assert.throws(() => readPersonLimits({ ...wanted, buy_per_usd: '1.239' }, rules()), /two decimal places/);
    assert.throws(() => readPersonLimits({ ...wanted, send_usdc: '0.5' }, rules()), /cannot be lower than 1 USDC/);
  });

  it('refuses a week that could never fit one buy', () => {
    const wanted = { buy_per_usd: '4', buy_weekly_usd: '2', send_usdc: '10', send_eth: '0.02', send_sol: '0.1' };
    assert.throws(() => readPersonLimits(wanted, rules()), /weekly limit cannot be lower than one buy/);
  });
});

describe('their limits become the rules', () => {
  it('replaces the per-buy and weekly numbers a buy is checked against', () => {
    const base = rules({ STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' });
    const theirs = readPersonLimits(
      { buy_per_usd: '4', buy_weekly_usd: '30', send_usdc: '10', send_eth: '0.02', send_sol: '0.1' },
      base,
    );
    const mine = rulesForPerson(base, { ...theirs, updated_at: 1 });
    assert.deepEqual(mine.limits.perBuy, { currency: 'USD', units: 400 });
    assert.deepEqual(mine.limits.weekly, { currency: 'USD', units: 3000 });
    assert.equal(mine.limits.symbols.length, base.limits.symbols.length);
    assert.equal(mine.enabled, base.enabled);
  });

  it('caps a transfer at the person’s own number, not the shipped one', () => {
    const theirs = readPersonLimits(
      { buy_per_usd: '2', buy_weekly_usd: '10', send_usdc: '1', send_eth: '0.01', send_sol: '0.01' },
      rules(),
    );
    const caps = sendCaps({ ...theirs, updated_at: null });
    assert.equal(caps.usdc, 1_000_000n);
    assert.equal(caps.base, 10_000_000_000_000_000n);
    assert.equal(caps.solana, 10_000_000n);
    assert.doesNotThrow(() => validateSend({ chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '1' }, caps));
    assert.throws(
      () => validateSend({ chain: 'base', asset: 'usdc', to: RECIPIENT, amount: '1.5' }, caps),
      /at most 1 USDC/,
    );
    assert.throws(
      () => validateSend({ chain: 'solana', asset: 'native', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: '0.02' }, caps),
      /at most 0.01 SOL/,
    );
  });
});

describe('limits belong to one person, in the database', () => {
  it('saves a set and reads it back, replacing rather than duplicating', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'person-limits-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('person-limits-1', SALT);
      assert.equal(await store.stockLimits(hash), null);
      await store.saveStockLimits({
        userRefHash: hash,
        buy_per_usd: '3.00',
        buy_weekly_usd: '20.00',
        send_usdc: '10',
        send_eth: '0.02',
        send_sol: '0.1',
        updated_at: 1_700_000_000_000,
      });
      assert.deepEqual(await store.stockLimits(hash), {
        buy_per_usd: '3.00',
        buy_weekly_usd: '20.00',
        send_usdc: '10',
        send_eth: '0.02',
        send_sol: '0.1',
        updated_at: 1_700_000_000_000,
      });
      await store.saveStockLimits({
        userRefHash: hash,
        buy_per_usd: '1.50',
        buy_weekly_usd: '8.00',
        send_usdc: '5',
        send_eth: '0.01',
        send_sol: '0.05',
        updated_at: 1_700_000_100_000,
      });
      const again = await store.stockLimits(hash);
      assert.equal(again?.buy_per_usd, '1.50');
      assert.equal(again?.send_sol, '0.05');
      assert.equal(again?.updated_at, 1_700_000_100_000);
      const other = store.userRefHash('person-limits-2', SALT);
      assert.equal(await store.stockLimits(other), null, 'one person’s limits never answer for another');
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the page a person opens', () => {
  it('mints a link that reads back, and refuses one that was tampered with', () => {
    const now = 1_700_000_000_000;
    const link = limitsLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: HASH, now });
    const url = new URL(link.url);
    assert.equal(url.pathname, '/limits');
    assert.equal(url.searchParams.get('u'), HASH);
    const good = readLimitsLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      now,
    });
    assert.deepEqual(good, { ok: true, userRefHash: HASH });

    const wrongSecret = readLimitsLink({
      secret: 'x'.repeat(40),
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      now,
    });
    assert.equal(wrongSecret.ok, false);

    const later = readLimitsLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      now: now + 8 * 24 * 60 * 60 * 1000,
    });
    assert.equal(later.ok, false);
    assert.match(later.ok === false ? later.reason : '', /expired/);
  });

  it('draws every slider with the person’s own value and the deployment’s floor and top', () => {
    const base = rules({ MAX_MAINNET_USD_PER_BUY: '5' });
    const fields = limitFields(base);
    const html = limitsPage({
      userRefHash: HASH,
      until: '9999999999',
      sig: 'b'.repeat(40),
      limits: defaultPersonLimits(base),
      fields,
      saved: true,
    });
    for (const field of fields) {
      assert.match(html, new RegExp(`name="${field.key}"`));
      assert.match(html, new RegExp(`max="${field.ceiling}"`));
      assert.match(html, new RegExp(`min="${field.floor}"`));
    }
    assert.match(html, /type="range"/);
    assert.match(html, /Saved\./);
    assert.match(html, /action="\/limits\?u=u_a{22}&amp;until=9999999999&amp;sig=b{40}"/);
    assert.doesNotMatch(html, /gradient/);
  });

  it('escapes what it prints and says plainly when a link is spent', () => {
    const base = rules();
    const html = limitsPage({
      userRefHash: HASH,
      until: '9999999999',
      sig: 'b'.repeat(40),
      limits: defaultPersonLimits(base),
      fields: limitFields(base),
      problem: '<script>alert(1)</script>',
    });
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(limitsClosed('This link has expired.'), /expired/);
  });
});
