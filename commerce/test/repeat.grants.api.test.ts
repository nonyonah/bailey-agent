/**
 * Repeat-buy grants: the person's explicit permission for their agent to repeat
 * one purchase, given with their passkey and to no one else.
 *
 * Held here: a grant is pending until the person approves it; the agent's key
 * alone cannot approve it; an order inside an active grant needs no approval link
 * and counts against it; anything outside the grant, for another person, or past
 * its runs or expiry is refused and needs the person again.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import type { MerchantAdapter, QuoteTerms } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';

const SALT = 'repeat-grant-salt-0123456789abcdef';
const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

function naira(value: string) {
  return parseMoney(value, 'NGN');
}

/** One shop with two items, so a grant can be for one and tested against the other. */
function shop(): MerchantAdapter {
  const item = (itemId: string, title: string, amount: string) => {
    const unit = naira(amount);
    return { itemId, title, unit };
  };
  const items: Record<string, { title: string; unit: ReturnType<typeof naira> }> = {
    'shop:rice': item('shop:rice', 'Rice 5kg', '12000.00'),
    'shop:oil': item('shop:oil', 'Groundnut oil 1L', '8000.00'),
  };
  return {
    id: 'shop',
    modes: ['handoff'],
    rails: [],
    allowlist: [],
    async search() {
      return { items: [], cached: false };
    },
    async item() {
      throw new Error('not used');
    },
    async quote(request): Promise<QuoteTerms> {
      const found = items[request.itemId];
      if (!found) throw new Error('no such item');
      const now = Date.now();
      const total = { currency: 'NGN' as const, units: found.unit.units * request.quantity };
      return {
        merchant: 'shop',
        itemId: request.itemId,
        title: found.title,
        quantity: request.quantity,
        unitPrice: found.unit,
        subtotal: total,
        fees: { delivery: naira('0.01'), service: naira('0.01'), other: [] },
        total,
        totalIsFinal: true,
        paymentMethod: 'merchant_checkout',
        mode: 'handoff',
        delivery: { summary: 'Lekki, Lagos', targetHash: 'h' },
        createdAt: now,
        expiresAt: now + 90_000,
      };
    },
    async startOrder() {
      return { merchantOrderId: 'shop_order_1' };
    },
    async getStatus() {
      return null;
    },
  };
}

let store: Store;
let api: { base: string; key: string; close(): Promise<void> };
let developer: { id: string; apiKey: string };

before(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bailey-grants-'));
  store = new Store(path.join(directory, 'grants.db'));
  developer = await store.registerDeveloper({ name: 'repeat grants', testMode: true });
  const registry = new AdapterRegistry();
  registry.register(shop());
  const server = createApiServer({
    store,
    registry,
    userSalt: SALT,
    approvalSecret: 'c'.repeat(40),
    reviewBaseUrl: 'https://review.bailey.test',
    caps: () => ({ perOrder: naira('50000.00'), daily: naira('200000.00'), weekly: naira('1000000.00'), monthly: naira('2000000.00') }),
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

/** Ask for a grant the way the agent does, and return its id and link. */
async function requestGrant(userRef: string, overrides: Record<string, unknown> = {}) {
  const asked = await call('/v1/repeat-grants', {
    user_ref: userRef,
    merchant: 'shop',
    item_id: 'shop:rice',
    title: 'Rice 5kg',
    quantity: 2,
    max_per_order: { amount: '25000.00', currency: 'NGN' },
    max_runs: 2,
    ...overrides,
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  return asked.body;
}

/** Create one order for an item, with or without a grant. */
async function order(userRef: string, itemId: string, quantity: number, grantId?: string, key?: string) {
  const quoted = await call('/v1/quote', {
    item_id: itemId,
    quantity,
    delivery: { type: 'address', address: ADDRESS },
    user_ref: userRef,
  });
  assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
  return call('/v1/orders', {
    quote_id: quoted.body.quote_id,
    idempotency_key: key ?? `key-${Math.random().toString(36).slice(2)}`,
    max_spend: quoted.body.total,
    user_ref: userRef,
    ...(grantId === undefined ? {} : { repeat_grant_id: grantId }),
  });
}

describe('repeat-buy grants', () => {
  it('starts pending, names the exact terms, and answers a signed link for the person', async () => {
    const grant = await requestGrant('person-a');
    assert.match(String(grant.grant_id), /^rgr_[0-9a-f]{24}$/);
    assert.equal(grant.status, 'pending_approval');
    assert.deepEqual(grant.terms, {
      merchant: 'shop',
      item_id: 'shop:rice',
      title: 'Rice 5kg',
      quantity: 2,
      max_per_order: { amount: '25000.00', currency: 'NGN' },
      max_runs: 2,
      expires_at: grant.expires_at,
    });
    const link = new URL(String(grant.approval_url));
    assert.equal(link.pathname, '/approve');
    assert.equal(link.searchParams.get('grant'), grant.grant_id);
    assert.match(link.searchParams.get('u') ?? '', /^u_[A-Za-z0-9_-]{22}$/);
    assert.match(link.searchParams.get('sig') ?? '', /^[0-9a-f]{40}$/);
    assert.match(String(grant.next_step), /passkey/);
    assert.match(String(grant.next_step), /cannot approve it/);
  });

  it('refuses to cover an order until the person has approved it with their passkey', async () => {
    const grant = await requestGrant('person-b');
    const refused = await order('person-b', 'shop:rice', 1, grant.grant_id);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'approval_required');
    assert.match(String(refused.body.message), /not active/);
  });

  it('serves the grant page its terms, and refuses a link it did not sign', async () => {
    const grant = await requestGrant('person-c');
    const link = new URL(String(grant.approval_url));
    const page = await fetch(`${api.base}/approve/grant/data${link.search}`);
    const body = (await page.json()) as Record<string, any>;
    assert.equal(page.status, 200, JSON.stringify(body));
    assert.equal(body.grant.grant_id, grant.grant_id);
    assert.equal(body.enrolled, false, 'no passkey is enrolled yet');
    assert.equal(body.terms_hash, grant.terms_hash);

    const forged = new URL(String(grant.approval_url));
    forged.searchParams.set('sig', '0'.repeat(40));
    const refused = await fetch(`${api.base}/approve/grant/data${forged.search}`);
    assert.equal(refused.status, 410);

    // The grant link is not the passkey link: it cannot enrol a passkey.
    const asked = await call('/approve/grant/passkey/options', { kind: 'register', ...Object.fromEntries(link.searchParams) });
    assert.equal(asked.status, 403, JSON.stringify(asked.body));
    assert.equal(asked.body.error, 'forbidden');
    assert.match(String(asked.body.message), /passkey link/i);
  });

  it('covers a repeat order once approved, with no approval link and one run spent', async () => {
    const userRef = 'person-d';
    const grant = await requestGrant(userRef);
    const approved = await store.approveRepeatGrant({
      id: grant.grant_id,
      userRefHash: store.userRefHash(userRef, SALT),
      challengeId: 'pk_1',
      termsHash: grant.terms_hash,
    });
    assert.equal(approved.status, 'active');

    const first = await order(userRef, 'shop:rice', 2, grant.grant_id);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.approved, true, 'the grant is the approval the order carries');
    assert.equal(first.body.approval_url, undefined, 'no approval link is needed inside the grant');
    assert.equal(first.body.repeat_grant.runs_used, 1);
    assert.equal(first.body.repeat_grant.runs_left, 1);
    assert.match(String(first.body.next_step), /repeat grant covers this order/);

    // The order can be placed straight away, because its approval is recorded.
    const placed = await call(`/v1/orders/${first.body.order_id}/place`, { user_ref: userRef });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.merchant_order_ref, 'shop_order_1');

    const second = await order(userRef, 'shop:rice', 1, grant.grant_id);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.repeat_grant.runs_used, 2);
    assert.equal(second.body.repeat_grant.runs_left, 0);

    // The third is refused: the grant is spent, and the person has to be asked again.
    const third = await order(userRef, 'shop:rice', 1, grant.grant_id);
    assert.equal(third.status, 409, JSON.stringify(third.body));
    assert.equal(third.body.error, 'approval_required');
    assert.match(String(third.body.message), /no orders left/);
  });

  it('refuses a grant used for another item, another quantity, or above its ceiling', async () => {
    const userRef = 'person-e';
    const grant = await requestGrant(userRef);
    await store.approveRepeatGrant({
      id: grant.grant_id,
      userRefHash: store.userRefHash(userRef, SALT),
      challengeId: 'pk_e',
      termsHash: grant.terms_hash,
    });

    const otherItem = await order(userRef, 'shop:oil', 1, grant.grant_id);
    assert.equal(otherItem.status, 409, JSON.stringify(otherItem.body));
    assert.equal(otherItem.body.error, 'approval_changed');
    assert.match(String(otherItem.body.message), /different item/);

    const tooMany = await order(userRef, 'shop:rice', 3, grant.grant_id);
    assert.equal(tooMany.status, 409, JSON.stringify(tooMany.body));
    assert.match(String(tooMany.body.message), /covers up to 2 of that item, not 3/);

    // 2 × ₦12,000 = ₦24,000 is inside the ₦25,000 ceiling; a dearer item is not.
    const dearer = await requestGrant(userRef, { item_id: 'shop:rice', max_per_order: { amount: '20000.00', currency: 'NGN' }, max_runs: 1 });
    await store.approveRepeatGrant({
      id: dearer.grant_id,
      userRefHash: store.userRefHash(userRef, SALT),
      challengeId: 'pk_dearer',
      termsHash: dearer.terms_hash,
    });
    const above = await order(userRef, 'shop:rice', 2, dearer.grant_id);
    assert.equal(above.status, 409, JSON.stringify(above.body));
    assert.match(String(above.body.message), /above the 20000\.00 NGN per order the person granted/);
  });

  it('refuses another person\'s grant and a revoked one', async () => {
    const grant = await requestGrant('person-f');
    await store.approveRepeatGrant({
      id: grant.grant_id,
      userRefHash: store.userRefHash('person-f', SALT),
      challengeId: 'pk_f',
      termsHash: grant.terms_hash,
    });
    const stolen = await order('person-g', 'shop:rice', 1, grant.grant_id);
    assert.equal(stolen.status, 404, JSON.stringify(stolen.body));

    const listed = await call(`/v1/repeat-grants?user_ref=person-f`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.grants[0].status, 'active');

    const revoked = await call(`/v1/repeat-grants/${grant.grant_id}/revoke`, { user_ref: 'person-f' });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.status, 'revoked');
    const after = await order('person-f', 'shop:rice', 1, grant.grant_id);
    assert.equal(after.status, 409, JSON.stringify(after.body));
    assert.match(String(after.body.message), /not active/);
  });

  it('still enforces the spend caps on a grant-covered order', async () => {
    const userRef = 'person-h';
    const grant = await requestGrant(userRef, { item_id: 'shop:oil', quantity: 10, max_per_order: { amount: '90000.00', currency: 'NGN' }, max_runs: 1 });
    await store.approveRepeatGrant({
      id: grant.grant_id,
      userRefHash: store.userRefHash(userRef, SALT),
      challengeId: 'pk_h',
      termsHash: grant.terms_hash,
    });
    const quoted = await call('/v1/quote', {
      item_id: 'shop:oil',
      quantity: 10,
      delivery: { type: 'address', address: ADDRESS },
      user_ref: userRef,
    });
    const created = await call('/v1/orders', {
      quote_id: quoted.body.quote_id,
      idempotency_key: 'cap-key',
      max_spend: { amount: '90000.00', currency: 'NGN' },
      user_ref: userRef,
      repeat_grant_id: grant.grant_id,
    });
    assert.equal(created.status, 402, JSON.stringify(created.body));
    assert.equal(created.body.error, 'spend_cap');
    // The refused order did not spend a run.
    const still = await store.repeatGrant(grant.grant_id);
    assert.equal(still.runsUsed, 0);
  });
});
