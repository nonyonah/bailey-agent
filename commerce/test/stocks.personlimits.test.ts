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
import type { Caps } from '../src/core/limits.ts';
import { parseMoney } from '../src/core/money.ts';
import { Store } from '../src/core/store.ts';
import { stockRulesFromEnv, type StockRules } from '../src/stocks/limits.ts';
import {
  LIMIT_CEILINGS,
  capsForPerson,
  defaultPersonLimits,
  limitFields,
  limitsView,
  readPersonLimits,
  rulesForPerson,
  sendCaps,
} from '../src/stocks/personlimits.ts';
import { validateSend } from '../src/stocks/walletops.ts';
import { LIMITS_TTL_SECONDS, limitsLink, readLimitsLink } from '../src/api/limitslink.ts';

const SALT = 'test-salt-0123456789abcdef0123456789';
const SECRET = 'l'.repeat(40);
const RECIPIENT = `0x${'b7'.repeat(20)}`;
const HASH = `u_${'a'.repeat(22)}`;

function rules(overrides: NodeJS.ProcessEnv = {}): StockRules {
  return stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia', ...overrides });
}

const naira = (value: string) => parseMoney(value, 'NGN');

/** The deployment's own caps, the defaults the limits page starts from. */
const CAPS: Caps = {
  perOrder: naira('50000.00'),
  daily: naira('1000000.00'),
  weekly: naira('5000000.00'),
  monthly: naira('10000000.00'),
};

const wantedValues = {
  buy_per_usd: '3',
  buy_weekly_usd: '20',
  send_usdc: '10',
  shop_per_order: '80000',
  send_eth: '0.02',
  send_sol: '0.1',
  currency: 'USD',
};

describe('where a person starts', () => {
  it('starts at the deployment numbers and says nobody has chosen yet', () => {
    const limits = defaultPersonLimits(rules({ STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' }), CAPS);
    assert.deepEqual(limits, {
      buy_per_usd: '2.00',
      buy_weekly_usd: '10.00',
      send_usdc: '25',
      shop_per_order: '50000.00',
      send_eth: '0.05',
      send_sol: '0.05',
      currency: 'NGN',
      updated_at: null,
    });
  });

  it('starts the shopping ceiling at the deployment’s per-order cap, right after the transfer', () => {
    const fields = limitFields(rules(), CAPS);
    assert.deepEqual(
      fields.map((field) => field.key),
      ['buy_per_usd', 'buy_weekly_usd', 'send_usdc', 'shop_per_order'],
    );
    const shop = fields.find((field) => field.key === 'shop_per_order');
    assert.equal(shop?.unit, 'NGN');
    assert.equal(shop?.usd, false);
    assert.equal(shop?.ceiling, `${LIMIT_CEILINGS.shop_per_order}.00`);
    const lower = limitFields(rules(), { ...CAPS, perOrder: naira('30000.00'), daily: naira('120000.00') });
    assert.equal(lower.find((field) => field.key === 'shop_per_order')?.ceiling, '120000.00');
  });

  it('never offers a per-buy slider past the operator’s own ceiling', () => {
    const fields = limitFields(rules({ MAX_MAINNET_USD_PER_BUY: '5' }), CAPS);
    const buy = fields.find((field) => field.key === 'buy_per_usd');
    assert.equal(buy?.ceiling, '5.00');
    const wide = limitFields(rules({ MAX_MAINNET_USD_PER_BUY: '999' }), CAPS);
    assert.equal(wide.find((field) => field.key === 'buy_per_usd')?.ceiling, LIMIT_CEILINGS.buy_per_usd);
  });
});

describe('reading what a person set', () => {
  it('takes numbers from inside the sliders', () => {
    const base = rules();
    const wanted = readPersonLimits(wantedValues, base, CAPS);
    assert.equal(wanted.buy_per_usd, '3.00');
    assert.equal(wanted.buy_weekly_usd, '20.00');
    assert.equal(wanted.send_usdc, '10.00');
    assert.equal(wanted.shop_per_order, '80000.00');
    assert.equal(wanted.send_eth, '0.02');
    assert.equal(wanted.send_sol, '0.1');
    assert.equal(wanted.currency, 'USD');
    assert.equal(wanted.updated_at, null);
  });

  it('refuses a number above the slider, naming the most this deployment will move', () => {
    assert.throws(
      () => readPersonLimits({ ...wantedValues, send_usdc: '1000' }, rules(), CAPS),
      /cannot be higher than 250\.00 USD/,
    );
    // ETH and SOL are no longer settable, so their old caps cannot be exceeded here;
    // what a person had is carried instead of reset (covered below).
    assert.throws(() => readPersonLimits({ ...wantedValues, buy_per_usd: '999' }, rules(), CAPS), /cannot be higher than/);
    assert.throws(
      () => readPersonLimits({ ...wantedValues, shop_per_order: '1000001' }, rules(), CAPS),
      /cannot be higher than 1000000\.00 USD/,
    );
    assert.throws(
      () => readPersonLimits({ ...wantedValues, shop_per_order: '500' }, rules(), CAPS),
      /cannot be lower than 1000\.00 USD/,
    );
  });

  it('refuses a number no one could use', () => {
    // ' 3' is not in this list: a padded number is trimmed and kept, on purpose.
    for (const bad of ['', '0', '-1', 'abc', '1e3', '0.0000001']) {
      assert.throws(() => readPersonLimits({ ...wantedValues, send_usdc: bad }, rules(), CAPS), CommerceError, bad);
    }
    assert.throws(() => readPersonLimits({ ...wantedValues, buy_per_usd: '1.239' }, rules(), CAPS), /two decimal places/);
    assert.throws(() => readPersonLimits({ ...wantedValues, send_usdc: '0.5' }, rules(), CAPS), /cannot be lower than 1\.00 USD/);
  });

  it('refuses a week that could never fit one buy', () => {
    assert.throws(
      () => readPersonLimits({ ...wantedValues, buy_per_usd: '4', buy_weekly_usd: '2' }, rules(), CAPS),
      /weekly limit cannot be lower than one buy/,
    );
  });

  it('carries a field a page did not send instead of wiping it', () => {
    const before = readPersonLimits(wantedValues, rules(), CAPS);
    const { shop_per_order: _dropped, ...oldPage } = wantedValues;
    const saved = readPersonLimits(oldPage, rules(), CAPS, { ...before, updated_at: 1 });
    assert.equal(saved.shop_per_order, '80000.00', 'the person’s own number stays');
    const none = readPersonLimits({ ...oldPage, buy_per_usd: '2', buy_weekly_usd: '10', send_usdc: '5' }, rules(), CAPS);
    assert.equal(none.shop_per_order, '50000.00', 'and a new person starts at the deployment default');
  });
});

describe('their limits become the rules', () => {
  it('replaces the per-buy and weekly numbers a buy is checked against', () => {
    const base = rules({ STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' });
    const theirs = readPersonLimits(
      { buy_per_usd: '4', buy_weekly_usd: '30', send_usdc: '10', shop_per_order: '80000', send_eth: '0.02', send_sol: '0.1' },
      base,
      CAPS,
    );
    const mine = rulesForPerson(base, { ...theirs, updated_at: 1 });
    assert.deepEqual(mine.limits.perBuy, { currency: 'USD', units: 400 });
    assert.deepEqual(mine.limits.weekly, { currency: 'USD', units: 3000 });
    assert.equal(mine.limits.symbols.length, base.limits.symbols.length);
    assert.equal(mine.enabled, base.enabled);
  });

  it('caps a transfer at the person’s own number, not the shipped one', () => {
    const theirs = readPersonLimits(
      { buy_per_usd: '2', buy_weekly_usd: '10', send_usdc: '1', shop_per_order: '50000', send_eth: '0.01', send_sol: '0.01' },
      rules(),
      CAPS,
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

describe('one currency across every limit', () => {
  const RATE = 1400;
  const mine = { ...defaultPersonLimits(rules({ STOCKS_PER_BUY_USD: '2', STOCKS_WEEKLY_USD: '10' }), CAPS), updated_at: 1 };

  it('shows every limit in naira at the day’s rate, bounds included', () => {
    const view = limitsView(mine, rules(), CAPS, RATE);
    assert.equal(view.currency, 'NGN');
    assert.equal(view.fx_rate, RATE);
    assert.equal(view.limits.buy_per_usd, '2800.00');
    assert.equal(view.limits.buy_weekly_usd, '14000.00');
    assert.equal(view.limits.send_usdc, '35000.00');
    assert.equal(view.limits.shop_per_order, '50000.00');
    const buy = view.fields.find((field) => field.key === 'buy_per_usd');
    assert.equal(buy?.unit, 'NGN');
    assert.equal(buy?.usd, false);
    assert.equal(buy?.floor, '700.00');
    assert.equal(buy?.ceiling, '7000.00');
    const shop = view.fields.find((field) => field.key === 'shop_per_order');
    assert.equal(shop?.ceiling, '1000000.00');
  });

  it('shows every limit in dollars when that is the currency chosen', () => {
    const view = limitsView({ ...mine, currency: 'USD' }, rules(), CAPS, RATE);
    assert.equal(view.currency, 'USD');
    assert.equal(view.limits.buy_per_usd, '2.00');
    assert.equal(view.limits.send_usdc, '25.00');
    assert.equal(view.limits.shop_per_order, '35.71');
    const shop = view.fields.find((field) => field.key === 'shop_per_order');
    assert.equal(shop?.unit, 'USD');
    assert.equal(shop?.usd, true);
    assert.equal(shop?.ceiling, '714.29');
    assert.equal(shop?.floor, '0.71');
  });

  it('reads what was typed in the chosen currency back into the unit it is enforced in', () => {
    const inNaira = readPersonLimits(
      { buy_per_usd: '2800', buy_weekly_usd: '14000', send_usdc: '35000', shop_per_order: '50000', currency: 'NGN' },
      rules(),
      CAPS,
      undefined,
      RATE,
    );
    assert.equal(inNaira.buy_per_usd, '2.00');
    assert.equal(inNaira.send_usdc, '25.00');
    assert.equal(inNaira.shop_per_order, '50000.00');
    assert.equal(inNaira.currency, 'NGN');

    const inDollars = readPersonLimits(
      { buy_per_usd: '2', buy_weekly_usd: '10', send_usdc: '25', shop_per_order: '35.71', currency: 'USD' },
      rules(),
      CAPS,
      undefined,
      RATE,
    );
    assert.equal(inDollars.shop_per_order, '49994.00');
    assert.equal(inDollars.buy_per_usd, '2.00');
    assert.equal(inDollars.currency, 'USD');
  });

  it('names the bound in the currency the person was looking at', () => {
    assert.throws(
      () => readPersonLimits({ buy_per_usd: '7000.01', currency: 'NGN' }, rules(), CAPS, undefined, RATE),
      /One stock buy cannot be higher than 7000\.00 NGN/,
    );
    assert.throws(
      () => readPersonLimits({ shop_per_order: '714.30', currency: 'USD' }, rules(), CAPS, undefined, RATE),
      /One shopping order cannot be higher than 714\.29 USD/,
    );
    assert.throws(
      () => readPersonLimits({ ...wantedValues, currency: 'EUR' }, rules(), CAPS),
      /currency must be NGN or USD/,
    );
  });

  it('keeps the currency when a page sends only numbers', () => {
    const before = { ...mine, currency: 'USD' as const };
    const saved = readPersonLimits({ buy_per_usd: '3' }, rules(), CAPS, before, RATE);
    assert.equal(saved.currency, 'USD');
    assert.equal(saved.buy_per_usd, '3.00');
  });
});

describe('the per-order shopping ceiling', () => {
  it('is the person’s own number in place of the shipped per-order cap', () => {
    const theirs = readPersonLimits(wantedValues, rules(), CAPS);
    const mine = capsForPerson(CAPS, { ...theirs, updated_at: 1 });
    assert.deepEqual(mine.perOrder, naira('80000.00'));
    assert.deepEqual(mine.daily, CAPS.daily, 'the windows are untouched');
    assert.deepEqual(mine.weekly, CAPS.weekly);
    assert.deepEqual(mine.monthly, CAPS.monthly);
  });

  it('never lets one order be more than the deployment lets a person spend in a day', () => {
    const theirs = readPersonLimits({ ...wantedValues, shop_per_order: '150000' }, rules(), CAPS);
    const mine = capsForPerson({ ...CAPS, daily: naira('100000.00'), weekly: naira('500000.00'), monthly: naira('1000000.00') }, { ...theirs, updated_at: 1 });
    assert.deepEqual(mine.perOrder, naira('100000.00'));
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
        shop_per_order: '80000.00',
        send_eth: '0.02',
        send_sol: '0.1',
        currency: 'NGN',
        updated_at: 1_700_000_000_000,
      });
      assert.deepEqual(await store.stockLimits(hash), {
        buy_per_usd: '3.00',
        buy_weekly_usd: '20.00',
        send_usdc: '10',
        shop_per_order: '80000.00',
        send_eth: '0.02',
        send_sol: '0.1',
        currency: 'NGN',
        updated_at: 1_700_000_000_000,
      });
      await store.saveStockLimits({
        userRefHash: hash,
        buy_per_usd: '1.50',
        buy_weekly_usd: '8.00',
        send_usdc: '5',
        shop_per_order: '120000.00',
        send_eth: '0.01',
        send_sol: '0.05',
        currency: 'USD',
        updated_at: 1_700_000_100_000,
      });
      const again = await store.stockLimits(hash);
      assert.equal(again?.buy_per_usd, '1.50');
      assert.equal(again?.shop_per_order, '120000.00');
      assert.equal(again?.currency, 'USD');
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

describe('the link a person opens', () => {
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
      now: now + (LIMITS_TTL_SECONDS + 1) * 1000,
    });
    assert.equal(later.ok, false);
    assert.match(later.ok === false ? later.reason : '', /expired/);
  });
});
