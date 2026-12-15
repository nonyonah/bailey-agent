/**
 * The vault's limit on a stored card: what a person sets, and who enforces it.
 *
 * Agentcard holds the card and the preset that caps it; this is the small client
 * that reads the card, saves the cap and attaches it, plus the shape of the
 * signed link that opens the page where all of it is shown.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError } from '../src/core/errors.ts';
import {
  AgentcardVaultPresets,
  CARD_LIMIT,
  cardPresetName,
  readCardLimit,
} from '../src/payments/vaultpreset.ts';
import { readVaultPageLink, vaultPageLink } from '../src/api/limitslink.ts';

const SECRET = 's'.repeat(40);
const HASH = `u_${'a'.repeat(22)}`;

/** A stand-in for Agentcard's vault API: one card, presets kept in a map. */
function fakeAgentcard() {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const presets = new Map<string, { perDay: number; cards: string[] }>();
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, url, ...(body ? { body } : {}) });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

    if (url.endsWith('/oauth/token')) return json(200, { access_token: 'tok_test', expires_in: 3600 });
    if (url.includes('/vault_cards')) {
      return json(200, {
        object: 'list',
        data: [{ object: 'vault_card', id: 'vc_1', brand: 'visa', last4: '4832', expiry_month: 12, expiry_year: 2029 }],
      });
    }
    const attachments = /\/vault\/presets\/([^/]+)\/attachments$/.exec(url);
    if (attachments && method === 'PUT') {
      const name = attachments[1] as string;
      const preset = presets.get(name);
      if (!preset) return json(404, { error: { code: 'preset_not_found', message: 'no such preset' } });
      const card = String(body?.target_id ?? '');
      if (card !== 'vc_1') return json(404, { error: { code: 'card_not_found', message: 'No stored card with that id' } });
      if (!preset.cards.includes(card)) preset.cards.push(card);
      return json(200, {
        object: 'vault_preset',
        name,
        summary: `Up to $${preset.perDay.toFixed(2)} per day.`,
        attachments: preset.cards.map((id) => ({ kind: 'card', target_id: id, last4: '4832' })),
      });
    }
    const one = /\/vault\/presets\/([^/]+)$/.exec(url);
    if (one && method === 'PUT') {
      const name = one[1] as string;
      const perDay = Number(body?.per_day);
      if (!(perDay >= 1)) return json(400, { error: { code: 'policy_invalid', message: '--per-day must be at least $1.00.' } });
      presets.set(name, { perDay, cards: presets.get(name)?.cards ?? [] });
      return json(200, {
        object: 'vault_preset',
        name,
        summary: `Up to $${perDay.toFixed(2)} per day.`,
        attachments: presets.get(name)!.cards.map((id) => ({ kind: 'card', target_id: id })),
      });
    }
    if (one && method === 'GET') {
      const name = one[1] as string;
      const preset = presets.get(name);
      if (!preset) return json(404, { error: { code: 'preset_not_found', message: 'no such preset' } });
      return json(200, {
        object: 'vault_preset',
        name,
        summary: `Up to $${preset.perDay.toFixed(2)} per day.`,
        attachments: preset.cards.map((id) => ({ kind: 'card', target_id: id })),
      });
    }
    return json(404, { error: { code: 'not_found', message: `no route ${method} ${url}` } });
  }) as unknown as typeof fetch;
  return { impl, calls, presets };
}

describe('the card limit a person sets', () => {
  it('reads plain dollars into a canonical amount', () => {
    assert.equal(readCardLimit('50'), '50.00');
    assert.equal(readCardLimit('12.5'), '12.50');
    assert.equal(readCardLimit(' 7 '), '7.00');
  });

  it('refuses anything outside the floor, the ceiling or the shape', () => {
    for (const bad of ['0', '0.5', '-1', 'abc', '1e3', '1.234', '']) {
      assert.throws(() => readCardLimit(bad), CommerceError, bad);
    }
    assert.throws(() => readCardLimit('0.5'), new RegExp(`lower than \\$${CARD_LIMIT.floor}`));
    assert.throws(() => readCardLimit(String(Number(CARD_LIMIT.ceiling) + 1)), /higher than/);
    assert.throws(() => readCardLimit(50), /plain dollar amount/);
  });

  it('names one preset per person from their salted hash, and never their text', () => {
    const name = cardPresetName(HASH);
    assert.equal(name, `bailey-card-${'a'.repeat(22)}`);
    assert.ok(name.length <= 64);
    assert.throws(() => cardPresetName('person-7'));
  });
});

describe('the vault presets client', () => {
  it('reads the cards a person has stored, display fields only', async () => {
    const fake = fakeAgentcard();
    const presets = new AgentcardVaultPresets('id', 'secret', fake.impl);
    const cards = await presets.cards('usr_1');
    assert.deepEqual(cards, [{ id: 'vc_1', brand: 'visa', last4: '4832', expiryMonth: 12, expiryYear: 2029 }]);
    assert.match(fake.calls.at(-1)?.url ?? '', /\/vault_cards\?user_id=usr_1$/);
  });

  it('surfaces Agentcard’s refusal with its own code and never the secret', async () => {
    const fake = fakeAgentcard();
    const presets = new AgentcardVaultPresets('id', 'secret', fake.impl);
    await presets.save('bailey-card-x', '50.00');
    await assert.rejects(
      () => presets.attach('bailey-card-x', 'vc_missing'),
      (error: CommerceError) =>
        error.code === 'rail_unavailable'
        && /No stored card/.test(error.message)
        && (error.details as { code?: string }).code === 'card_not_found',
    );
  });

  it('saves the cap, attaches it to the card and reads it back', async () => {
    const fake = fakeAgentcard();
    const presets = new AgentcardVaultPresets('id', 'secret', fake.impl);
    assert.equal(await presets.read('bailey-card-x'), null);
    const saved = await presets.save('bailey-card-x', '50.00');
    assert.equal(saved.summary, 'Up to $50.00 per day.');
    const put = fake.calls.find((call) => call.method === 'PUT' && call.url.endsWith('/vault/presets/bailey-card-x'));
    assert.deepEqual(put?.body, { per_day: 50 });

    const attached = await presets.attach('bailey-card-x', 'vc_1');
    assert.deepEqual(attached.attachedCards, ['vc_1']);
    const back = await presets.read('bailey-card-x');
    assert.equal(back?.summary, 'Up to $50.00 per day.');
    assert.deepEqual(back?.attachedCards, ['vc_1']);
  });
});

describe('the link a person opens to their vault page', () => {
  it('points at /vault, names only the person’s hash, and reads back', () => {
    const now = 1_000_000_000_000;
    const link = vaultPageLink({ secret: SECRET, origin: 'https://bailey.test/', userRefHash: HASH, now });
    const url = new URL(link.url);
    assert.equal(url.pathname, '/vault');
    assert.equal(url.searchParams.get('u'), HASH);
    const read = readVaultPageLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      now,
    });
    assert.deepEqual(read, { ok: true, userRefHash: HASH });
  });

  it('refuses another secret, a changed hash and an expired link', () => {
    const now = 1_000_000_000_000;
    const link = vaultPageLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: HASH, now });
    const url = new URL(link.url);
    const read = (over: { secret?: string; u?: string | null; now?: number } = {}) =>
      readVaultPageLink({
        secret: over.secret ?? SECRET,
        userRefHash: over.u === undefined ? url.searchParams.get('u') : over.u,
        until: url.searchParams.get('until'),
        sig: url.searchParams.get('sig'),
        now: over.now ?? now,
      });
    assert.equal(read({ secret: 'x'.repeat(40) }).ok, false);
    assert.equal(read({ u: `u_${'b'.repeat(22)}` }).ok, false);
    assert.equal(read({ now: now + 8 * 24 * 60 * 60 * 1000 }).ok, false);
  });
});
