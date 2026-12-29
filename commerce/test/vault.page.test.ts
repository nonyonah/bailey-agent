/**
 * The vault page: the card a person stored, the cap Agentcard puts on it, and the
 * limits Bailey answers to, on one signed link.
 *
 * The point of these is that the two sets of numbers stay told apart: the card
 * limit is saved as an Agentcard preset attached to the stored card, the Bailey
 * limits are ours, and neither request can set the other's number.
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
import { limitsLink, readLimitsLink, readVaultPageLink, vaultPageLink } from '../src/api/limitslink.ts';
import { cardPresetName, type VaultPresets } from '../src/payments/vaultpreset.ts';
import type { StockRuntime } from '../src/config.ts';

const SALT = 'vault-page-salt-0123456789abcdef';
const SECRET = 'v'.repeat(40);
const USER_REF = 'person-vault';

interface FakePreset {
  name: string;
  perDay: string;
  cards: string[];
}

/** An Agentcard stand-in: one stored card and one preset per name. */
function fakePresets(cards: Array<{ id: string; brand: string; last4: string }>) {
  const saved = new Map<string, FakePreset>();
  const calls: string[] = [];
  const view = (preset: FakePreset) => ({
    name: preset.name,
    summary: `Up to $${Number(preset.perDay).toFixed(2)} per day.`,
    attachedCards: [...preset.cards],
  });
  const presets: VaultPresets = {
    async cards(userId: string) {
      calls.push(`cards:${userId}`);
      return cards.map((card) => ({ ...card, expiryMonth: 12, expiryYear: 2029 }));
    },
    async read(name: string) {
      calls.push(`read:${name}`);
      const preset = saved.get(name);
      return preset ? view(preset) : null;
    },
    async save(name: string, perDay: string) {
      calls.push(`save:${name}:${perDay}`);
      const existing = saved.get(name);
      const preset = { name, perDay, cards: existing?.cards ?? [] };
      saved.set(name, preset);
      return view(preset);
    },
    async attach(name: string, cardId: string) {
      calls.push(`attach:${name}:${cardId}`);
      const preset = saved.get(name);
      if (!preset) throw new Error('a preset must exist before it is attached');
      if (!cards.some((card) => card.id === cardId)) throw new Error('no stored card with that id');
      if (!preset.cards.includes(cardId)) preset.cards.push(cardId);
      return view(preset);
    },
  };
  return { presets, saved, calls };
}

function runtime(): StockRuntime {
  return {
    rules: stockRulesFromEnv({ STOCKS_ENABLED: 'true', NETWORK: 'sepolia' }),
    catalogue: {} as never,
    dex: {} as never,
    chain: {} as never,
    signer: null,
    solana: {
      stocks: {} as never,
      jupiter: {} as never,
      cluster: {} as never,
      signer: null,
      gate: { minReserveUsd: 0, maxImpactPct: 100 },
    },
    solanaEnabled: false,
  };
}

async function apiWith(options: {
  cards?: Array<{ id: string; brand: string; last4: string }>;
  /** The vault refuses to open a page, as it does when its own API is down. */
  sessionFails?: boolean;
} = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'commerce-vault-page-'));
  const store = new Store(path.join(directory, 'vault.db'));
  const developer = await store.registerDeveloper({ name: 'vault-page', testMode: true });
  const vault = fakePresets(options.cards ?? [{ id: 'vc_1', brand: 'visa', last4: '4832' }]);
  const session = {
    id: 'vs_test12345678',
    url: 'https://vault.agentcard.test/v?vs=test',
    poll_interval: 3,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    status: 'pending',
    user_id: null as string | null,
    test_mode: true,
  };
  const server = createApiServer({
    store,
    registry: new AdapterRegistry(),
    userSalt: SALT,
    approvalSecret: SECRET,
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => ({
      perOrder: parseMoney('50000.00', 'NGN'),
      daily: parseMoney('200000.00', 'NGN'),
      weekly: parseMoney('1000000.00', 'NGN'),
      monthly: parseMoney('2000000.00', 'NGN'),
    }),
    stocks: runtime(),
    vaultSessions: {
      create: async () => {
        if (options.sessionFails === true) throw new Error('the vault is unreachable');
        return { ...session };
      },
      read: async (id: string) => ({ ...session, id, status: session.user_id ? 'linked' : 'pending' }),
    },
    vaultPresets: vault.presets,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const userRefHash = store.userRefHash(USER_REF, SALT);
  const link = vaultPageLink({ secret: SECRET, origin: base, userRefHash, now: Date.now() });
  const query = new URL(link.url).searchParams.toString();
  return {
    base,
    store,
    key: developer.apiKey,
    presets: vault,
    saved: vault.saved,
    calls: vault.calls,
    session,
    userRefHash,
    query,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const post = (api: { base: string; query: string }, route: string, body: Record<string, unknown> = {}) => {
  const params = new URLSearchParams(api.query);
  return fetch(`${api.base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      u: params.get('u'),
      until: params.get('until'),
      sig: params.get('sig'),
      ...body,
    }),
  });
};

describe('the vault page, before a card is stored', () => {
  let api: Awaited<ReturnType<typeof apiWith>>;

  before(async () => {
    api = await apiWith();
  });

  after(async () => {
    await api.close();
  });

  it('shows the default card limit beside the person’s Bailey limits', async () => {
    const response = await fetch(`${api.base}/vault/data?${api.query}`);
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.card.linked, false);
    assert.equal(body.card_limit.per_day, '100.00');
    assert.equal(body.card_limit.source, 'default');
    assert.equal(body.card_limit.attached, false);
    assert.equal(body.card_limit.field.key, 'card_per_day');
    assert.equal(body.card_limit.field.ceiling, '1000');
    assert.ok(body.fields.some((field: { key: string }) => field.key === 'send_usdc'));
    assert.match(String(body.note), /what Agentcard will authorise/);
    assert.equal(api.presets.calls.length, 0, 'an unlinked person costs no Agentcard call');
  });

  it('refuses a link that was tampered with or has run out', async () => {
    const tampered = new URL(`/vault/data?${api.query}`, api.base);
    tampered.searchParams.set('sig', 'f'.repeat(40));
    const refused = await fetch(tampered);
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 410);
    assert.match(String(body.message), /not made here/);
  });

  it('saves the Bailey limits from the same page', async () => {
    // The page sends what the person reads, in their currency: naira by default.
    const response = await post(api, '/vault', {
      values: { send_usdc: '16000', buy_per_usd: '4800', buy_weekly_usd: '32000' },
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.saved, true);
    assert.equal(body.currency, 'NGN');
    assert.equal(body.limits.send_usdc, '16000.00');
    assert.equal(body.card_limit, undefined, 'no card limit was sent, so none was saved');
    const stored = await api.store.stockLimits(api.userRefHash);
    assert.equal(stored?.send_usdc, '10.00', 'the limit itself is kept in the dollar it is enforced in');
    assert.equal(stored?.buy_per_usd, '3.00');
  });

  it('shows the shopping cap on the limits page, right after the transfer', async () => {
    const link = limitsLink({ secret: SECRET, origin: api.base, userRefHash: api.userRefHash, now: Date.now() });
    const query = new URL(link.url).searchParams.toString();
    const response = await fetch(`${api.base}/limits/data?${query}`);
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    const keys = body.fields.map((field: { key: string }) => field.key);
    assert.equal(keys.indexOf('shop_per_order'), keys.indexOf('send_usdc') + 1, 'the shopping cap follows the transfer');
    const shop = body.fields.find((field: { key: string }) => field.key === 'shop_per_order');
    assert.equal(shop.unit, 'NGN');
    assert.equal(shop.ceiling, '200000.00');
    assert.equal(body.limits.shop_per_order, '50000.00');
    assert.equal(body.currency, 'NGN');
    assert.equal(body.fx_rate, 1600);
    // Every limit is in the one currency, so the dollar limits are shown in naira.
    assert.equal(body.limits.send_usdc, '16000.00');
    assert.equal(body.fields.find((field: { key: string }) => field.key === 'send_usdc').unit, 'NGN');

    const saved = await fetch(`${api.base}/limits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...Object.fromEntries(new URLSearchParams(query)),
        values: { send_usdc: '16000', buy_per_usd: '4800', buy_weekly_usd: '32000', shop_per_order: '120000' },
      }),
    });
    const savedBody = (await saved.json()) as Record<string, any>;
    assert.equal(saved.status, 200, JSON.stringify(savedBody));
    assert.equal(savedBody.limits.shop_per_order, '120000.00');
    assert.equal((await api.store.stockLimits(api.userRefHash))?.shop_per_order, '120000.00');

    const again = await fetch(`${api.base}/limits/data?${query}`);
    const againBody = (await again.json()) as Record<string, any>;
    assert.equal(againBody.limits.shop_per_order, '120000.00');
  });

  it('shows every limit in dollars when the person switches the currency', async () => {
    const link = limitsLink({ secret: SECRET, origin: api.base, userRefHash: api.userRefHash, now: Date.now() });
    const query = new URL(link.url).searchParams.toString();
    const saved = await fetch(`${api.base}/limits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...Object.fromEntries(new URLSearchParams(query)),
        currency: 'USD',
        values: { shop_per_order: '75.00' },
      }),
    });
    const savedBody = (await saved.json()) as Record<string, any>;
    assert.equal(saved.status, 200, JSON.stringify(savedBody));
    assert.equal(savedBody.currency, 'USD');
    assert.equal(savedBody.limits.shop_per_order, '75.00');
    assert.equal(savedBody.limits.send_usdc, '10.00', 'the dollar limits are unchanged');
    assert.equal(savedBody.fields.find((field: { key: string }) => field.key === 'shop_per_order').unit, 'USD');
    // The limit itself is kept in naira, the unit it is enforced in: $75 at 1,600.
    assert.equal((await api.store.stockLimits(api.userRefHash))?.shop_per_order, '120000.00');
    assert.equal((await api.store.stockLimits(api.userRefHash))?.currency, 'USD');

    const read = await fetch(`${api.base}/limits/data?${query}`);
    const readBody = (await read.json()) as Record<string, any>;
    assert.equal(readBody.currency, 'USD');
    assert.equal(readBody.limits.shop_per_order, '75.00');
    assert.equal(readBody.limits.buy_per_usd, '3.00');
  });

  it('refuses a card limit before any card is stored there', async () => {
    const response = await post(api, '/vault', { card_limit: { per_day: '50' } });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match(String(body.message), /add a card to the vault before setting a limit/);
    assert.equal(api.saved.size, 0);
  });

  it('opens a vault link for the person, remembers it, and links when they finish', async () => {
    const created = await post(api, '/vault/session');
    const body = (await created.json()) as Record<string, any>;
    assert.equal(created.status, 200, JSON.stringify(body));
    assert.equal(body.url, 'https://vault.agentcard.test/v?vs=test');
    const remembered = await api.store.vaultSession('vs_test12345678');
    assert.equal(remembered?.userRefHash, api.userRefHash);

    // The person finishes on Agentcard's page: the next read of the vault page
    // finds them without waiting for a webhook.
    api.session.user_id = 'usr_vault12345';
    const read = await fetch(`${api.base}/vault/data?${api.query}`);
    const data = (await read.json()) as Record<string, any>;
    assert.equal(data.card.linked, true);
    assert.equal(data.card.cards[0].last4, '4832');
  });
});

describe('the vault page, with a card stored', () => {
  let api: Awaited<ReturnType<typeof apiWith>>;

  before(async () => {
    api = await apiWith();
    await api.store.linkVaultUser({ userRefHash: api.userRefHash, userId: 'usr_vault12345', testMode: true });
  });

  after(async () => {
    await api.close();
  });

  it('saves the card limit as a vault preset and attaches it to the card', async () => {
    const response = await post(api, '/vault', { card_limit: { per_day: '50' } });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.card_limit.per_day, '50.00');
    assert.equal(body.card_limit.summary, 'Up to $50.00 per day.');

    const name = cardPresetName(api.userRefHash);
    const preset = api.saved.get(name);
    assert.equal(preset?.perDay, '50.00');
    assert.deepEqual(preset?.cards, ['vc_1']);
    assert.ok(api.calls.includes(`attach:${name}:vc_1`));

    const stored = await api.store.vaultCardLimit(api.userRefHash);
    assert.equal(stored?.perDay, '50.00');
    assert.equal(stored?.preset, name);
  });

  it('shows the saved cap with Agentcard’s own words beside the Bailey limits', async () => {
    const response = await fetch(`${api.base}/vault/data?${api.query}`);
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.card.linked, true);
    assert.equal(body.card.cards[0].brand, 'visa');
    assert.equal(body.card_limit.per_day, '50.00');
    assert.equal(body.card_limit.source, 'saved');
    assert.equal(body.card_limit.summary, 'Up to $50.00 per day.');
    assert.equal(body.card_limit.attached, true);
    assert.equal(body.currency, 'NGN');
    assert.equal(body.limits.send_usdc, '40000.00', 'the default 25 USDC shown in naira at 1,600');
  });

  it('puts a saved cap back on a card that lost it', async () => {
    const name = cardPresetName(api.userRefHash);
    api.saved.get(name)!.cards.length = 0;
    api.calls.length = 0;
    await fetch(`${api.base}/vault/data?${api.query}`);
    assert.ok(api.calls.includes(`attach:${name}:vc_1`), 'the preset is attached again when a card lacks it');
  });

  it('refuses a card limit outside the floor and ceiling, touching no preset', async () => {
    const before = api.saved.get(cardPresetName(api.userRefHash))?.perDay;
    for (const bad of ['0', '0.5', '1001', 'abc']) {
      const response = await post(api, '/vault', { card_limit: { per_day: bad } });
      assert.equal(response.status, 400, bad);
    }
    assert.equal(api.saved.get(cardPresetName(api.userRefHash))?.perDay, before);
  });

  it('leaves the Bailey limits untouched when the card limit beside them is refused', async () => {
    const before = await api.store.stockLimits(api.userRefHash);
    const response = await post(api, '/vault', {
      values: { send_usdc: '12', buy_per_usd: '4', buy_weekly_usd: '30' },
      card_limit: { per_day: '0' },
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await api.store.stockLimits(api.userRefHash), before);
  });

  it('carries the vault page link on the card read an agent makes', async () => {
    const response = await fetch(`${api.base}/v1/vault/card?user_ref=${encodeURIComponent(USER_REF)}`, {
      headers: { 'x-api-key': api.key },
    });
    const body = (await response.json()) as Record<string, any>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.linked, true);
    // The card lives in the vault, so the vault's own page is the link a person gets.
    assert.equal(body.page_url, 'https://vault.agentcard.test/v?vs=test');
    // Bailey's own page stays reachable, as the limits page.
    assert.match(String(body.limits_url), /\/limits\?u=u_/);
    const url = new URL(body.limits_url);
    const read = readLimitsLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
    });
    assert.equal(read.ok, true, 'the limits link the agent hands over is one the page accepts');
  });

  it('never hands out the limits link as the card page', async () => {
    // A card purchase needs the vault's page. When the vault cannot open one, the
    // honest answer is nothing plus a reason — not Bailey's limits page, which
    // cannot add a card and leaves the person on a dead end.
    const api = await apiWith({ sessionFails: true });
    try {
      const response = await fetch(`${api.base}/v1/vault/card?user_ref=${encodeURIComponent(USER_REF)}`, {
        headers: { 'x-api-key': api.key },
      });
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.page_url, null);
      assert.equal(body.page_expires_at, null);
      assert.match(String(body.page_error), /did not open a card page/);
      assert.match(String(body.limits_url), /\/limits\?u=u_/);
    } finally {
      await api.close();
    }
  });
});
