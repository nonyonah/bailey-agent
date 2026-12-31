import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import type { AdapterRegistry } from '../src/core/merchant.ts';
import type { MerchantAdapter } from '../src/core/merchant.ts';
import type { CardVault } from '../src/payments/vault.ts';
import { CommerceError } from '../src/core/errors.ts';

const userSalt = 's'.repeat(32);
const approvalSecret = 'a'.repeat(40);

let db: Store;
let directory: string;
let base: string;
let apiKey: string;
let developerId: string;
let server: ReturnType<typeof createApiServer>;

const paidAdapter = (): MerchantAdapter => ({
  id: 'chowdeck',
  modes: ['handoff', 'browser'],
  rails: ['card_vault'],
  allowlist: ['www.chowdeck.com'],
  search: async () => ({ items: [], cached: false }) as never,
  item: async () => ({}) as never,
  quote: async () => ({}) as never,
  startOrder: async () => ({ merchantOrderId: 'x', url: 'https://www.chowdeck.com/checkout/' }),
  getStatus: async () => null,
  payByCard: async () => ({ kind: 'paid', transactionId: 'card_1', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } }),
});

const caps = {
  perOrder: parseMoney('50000.00', 'NGN'),
  // Every test in this file pays an order in the same store: the daily window
  // is roomy enough that the cap is not what this file is testing.
  daily: parseMoney('400000.00', 'NGN'),
  weekly: parseMoney('500000.00', 'NGN'),
  monthly: parseMoney('2000000.00', 'NGN'),
};

const vault = (enabled: boolean): CardVault => ({
  id: enabled ? 'agentcard' : 'none',
  enabled,
  merchantCheck: async () => 'supported',
  prepare: async () => ({ transactionId: 'card_1', nextAction: 'payment_ready' }),
  placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'card_1' }),
  status: async () => 'paid',
});

function startServer(options: { adapter: MerchantAdapter; vault?: CardVault; cardRetryGraceMs?: number }) {
  const registry = { get: () => options.adapter, has: () => true } as unknown as AdapterRegistry;
  const server = createApiServer({
    store: db,
    registry,
    userSalt,
    approvalSecret,
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => caps,
    ...(options.vault ? { vault: options.vault } : {}),
    ...(options.cardRetryGraceMs === undefined ? {} : { cardRetryGraceMs: options.cardRetryGraceMs }),
  });
  return server;
}

async function placedOrder(approved: boolean): Promise<string> {
  const quoteId = 'qte_' + 'a'.repeat(24);
  const at = Date.now();
  const total = parseMoney('6700.00', 'NGN');
  await db.rememberQuote(developerId, quoteId, {
    merchant: 'chowdeck',
    itemId: 'chowdeck:item-1',
    title: 'Generic Notebook A5',
    quantity: 1,
    unitPrice: total,
    subtotal: total,
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total,
    totalIsFinal: true,
    paymentMethod: 'vaulted_card',
    mode: 'handoff',
    delivery: { summary: 'Lagos, Lagos', targetHash: 'h'.repeat(32) },
    createdAt: at,
    expiresAt: at + 15 * 60 * 1000,
  }, at);
  const created = await db.createOrder(
    {
      developerId,
      merchant: 'chowdeck',
      quoteId,
      termsHash: 't'.repeat(32),
      title: 'Generic Notebook A5',
      quantity: 1,
      total: parseMoney('6700.00', 'NGN'),
      maxSpend: parseMoney('7000.00', 'NGN'),
      userRefHash: db.userRefHash('photon:+2348000000000', userSalt),
      idempotencyKey: `order-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      city: 'Lagos',
      device: 'desktop',
    },
    caps,
  );
  await db.recordEvent(developerId, created.id, { type: 'approval_opened', actor: 'system' });
  if (approved) {
    await db.recordEvent(developerId, created.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'chl_1', verifiedAt: Date.now(), termsHash: 't'.repeat(32) },
    });
  }
  return created.id;
}

async function startFresh(options: { adapter: MerchantAdapter; vault?: CardVault; cardRetryGraceMs?: number }) {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  server = startServer(options);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function payCard(orderId: string, body: Record<string, unknown> = { user_ref: 'photon:+2348000000000' }) {
  const response = await fetch(`${base}/v1/orders/${orderId}/pay-card`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function payVault(orderId: string, body: Record<string, unknown> = { user_ref: 'photon:+2348000000000' }) {
  const response = await fetch(`${base}/v1/orders/${orderId}/pay-vault`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** Where the run started by payCard stands, read the way a caller polls it. */
async function readCardPayment(orderId: string) {
  const response = await fetch(`${base}/v1/orders/${orderId}/pay-card`, { headers: { 'x-api-key': apiKey } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The order as the status read shows it. */
async function readOrder(orderId: string) {
  const response = await fetch(`${base}/v1/orders/${orderId}`, { headers: { 'x-api-key': apiKey } });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** Poll until the run settles, because a browser payment outlives one request. */
async function settledCardPayment(orderId: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const read = await readCardPayment(orderId);
    if (read.body.status !== 'paying') return read;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return readCardPayment(orderId);
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-card-'));
  db = new Store(path.join(directory, 'card.db'));
  const developer = await db.registerDeveloper({ name: 'Card', testMode: true });
  developerId = developer.id;
  apiKey = developer.apiKey;
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

describe('paying an approved order with the card vault', async () => {
  it('refuses when no card rail is configured', async () => {
    await startFresh({ adapter: paidAdapter() });
    const orderId = await placedOrder(true);
    const result = await payCard(orderId);
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'rail_unavailable');
  });

  it('refuses a card charge until the person approved the order, then pays it with the vault, and refuses a merchant with no card step', async () => {
    await startFresh({ adapter: paidAdapter(), vault: vault(true) });

    // The person's own passkey over the order comes before any card is charged.
    const unapproved = await placedOrder(false);
    const refused = await payCard(unapproved);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'approval_required');
    assert.match(String(refused.body.approval_url), /\/approve\?order=/);
    assert.equal((await db.order(developerId, unapproved)).status, 'awaiting_user', 'nothing was charged');

    const approved = await placedOrder(true);
    const started = await payCard(approved);
    assert.equal(started.status, 200);
    assert.equal(started.body.status, 'paying');
    assert.equal((await settledCardPayment(approved)).body.status, 'paid');

    const { payByCard: _drop, ...withoutCard } = paidAdapter();
    await startFresh({ adapter: withoutCard as MerchantAdapter, vault: vault(true) });
    const unsupported = await payCard(await placedOrder(true));
    assert.equal(unsupported.status, 422);
    assert.equal(unsupported.body.error, 'merchant_unsupported');
  });

  it('answers a Crossmint approval link while the allowance waits, and resumes once approved', async () => {
    let approved = false;
    let runs = 0;
    const crossmintAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        if (!approved) return { kind: 'pending', transactionId: 'oi_1', approvalUrl: null };
        return { kind: 'paid', transactionId: 'oi_1', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'verification_required' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => ({
        orderIntentId: 'oi_1',
        status: 'active',
        amount: { total: '6700.00', spent: '0.00', reserved: '0.00', available: '6700.00', currency: 'NGN' },
        rails: [{ rail: 'agentic-token', status: approved ? 'active' : 'pending_verification', credentialFormats: ['card'] }],
      }),
    } as unknown as CardVault;
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const orderId = await placedOrder(true);
    const started = await payCard(orderId);
    assert.equal(started.status, 200);
    assert.equal(started.body.status, 'paying');
    const waiting = await settledCardPayment(orderId);
    assert.equal(waiting.body.status, 'pending');
    assert.match(String(waiting.body.approval_url), /\/crossmint\/verify\?/);
    assert.match(String(waiting.body.next_step), /approve the card allowance/i);
    // Asking again while the person has not approved answers the same link and
    // does not start a second checkout run.
    const again = await payCard(orderId);
    assert.equal(again.body.status, 'pending');
    assert.equal(again.body.approval_url, waiting.body.approval_url);
    assert.equal(runs, 1);
    // Once the allowance is approved, the same call resumes the run and pays.
    approved = true;
    const resumed = await payCard(orderId);
    assert.equal(resumed.status, 200);
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    assert.equal(runs, 2);
  });

  it('hands the card adapter a signed consent for the order’s exact total, not a bare flag', async () => {
    let seen: unknown;
    const capturing: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async (_order, _context, _vault, _item, _terms, hooks) => {
        seen = hooks?.cardConsent;
        return { kind: 'paid', transactionId: 'card_consent', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: capturing, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    const consent = seen as { order_id?: string; total?: { units: number; currency: string }; sig?: string; expires_at?: number };
    assert.equal(consent.order_id, orderId);
    assert.deepEqual(consent.total, { currency: 'NGN', units: 670000 });
    assert.ok(typeof consent.sig === 'string' && consent.sig.length > 20, 'the consent is signed');
    assert.ok(typeof consent.expires_at === 'number' && consent.expires_at > Date.now(), 'the consent expires on its own');
  });

  it('re-checks caps and waits for a fresh approval when the store charges a different total', async () => {
    const repricedAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => ({
        kind: 'paid',
        transactionId: 'card_repriced',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        amount: parseMoney('6800.00', 'NGN'),
      }),
    };
    await startFresh({ adapter: repricedAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const held = await settledCardPayment(orderId);
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(held.body.status, 'pending');
    assert.equal(held.body.approval_required, true);
    assert.match(String(held.body.approval_url), /\/approve\?order=/);
    assert.deepEqual(held.body.charged, { currency: 'NGN', units: 680000 });
    const waiting = await readOrder(orderId);
    assert.equal(waiting.body.status, 'awaiting_user', 'an unapproved total change is not recorded paid');
    assert.equal(waiting.body.total.amount, '6800.00');
    assert.equal(waiting.body.total.currency, 'NGN');
    assert.equal(waiting.body.approved, false, 'the old approval does not cover the new total');
    assert.equal(waiting.body.approval_required, true);
    // The repriced terms describe one item at the new total, not the old line
    // items stretched over it.
    const repricedOrder = await db.order(developerId, orderId);
    const repricedTerms = await db.quoteForOrder(developerId, repricedOrder.quoteId);
    assert.ok(repricedTerms !== null);
    assert.equal(repricedTerms.quantity, 1);
    assert.deepEqual(repricedTerms.unitPrice, { currency: 'NGN', units: 680_000 });
    assert.deepEqual(repricedTerms.total, { currency: 'NGN', units: 680_000 });
    const repricedLines = repricedTerms.lines ?? [];
    assert.equal(repricedLines.length, 1);
    assert.equal(repricedLines[0]?.quantity, 1);
    assert.deepEqual(repricedLines[0]?.unitPrice, { currency: 'NGN', units: 680_000 });
    // The person approves the new total: the same charge is recorded, not charged again.
    const latest = await db.order(developerId, orderId);
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'chl_2', verifiedAt: Date.now(), termsHash: latest.termsHash },
    });
    const recorded = await payCard(orderId);
    assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    const done = await db.order(developerId, orderId);
    assert.equal(done.status, 'paid');
    assert.equal(done.receipt, 'card:card_repriced');
  });

  it('fails a charge above the approved ceiling even when the store takes it', async () => {
    const overAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => ({
        kind: 'paid',
        transactionId: 'card_over_ceiling',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        amount: parseMoney('8000.00', 'NGN'),
      }),
    };
    await startFresh({ adapter: overAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const failed = await settledCardPayment(orderId);
    assert.equal(failed.body.status, 'failed');
    assert.match(String(failed.body.reason), /above the/);
    assert.deepEqual(failed.body.charged, { currency: 'NGN', units: 800000 });
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
  });

  it('never re-fills a card run whose card was already filled while the allowance shows no charge yet', async () => {
    let runs = 0;
    let spent = '0.00';
    const filledAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'pending', transactionId: 'oi_1', approvalUrl: null, injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'payment_ready' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => ({
        orderIntentId: 'oi_1',
        status: 'active',
        amount: { total: '6700.00', spent, reserved: '0.00', available: '6700.00', currency: 'NGN' },
        rails: [{ rail: 'agentic-token', status: 'active', credentialFormats: ['card'] }],
      }),
    } as unknown as CardVault;
    await startFresh({ adapter: filledAdapter, vault: crossmintVault });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const pending = await settledCardPayment(orderId);
    assert.equal(pending.body.status, 'pending');
    assert.deepEqual(pending.body.filled, ['number', 'expiry', 'cvc']);
    assert.equal(runs, 1);
    // Asking again while the allowance shows nothing does not fill the card a second time.
    const again = await payCard(orderId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'pending');
    assert.equal(runs, 1, 'the filled run was not filled again');
    // The charge lands on the allowance: the same run is recorded paid.
    spent = '6700.00';
    const reconciled = await payCard(orderId);
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.status, 'paid');
    assert.equal(runs, 1);
  });

  it('waits out a short grace window before honouring a retry on an unused allowance', async () => {
    let runs = 0;
    const crossmintAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'paid', transactionId: 'oi_1', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'payment_ready' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => ({
        orderIntentId: 'oi_1',
        status: 'active',
        amount: { total: '6700.00', spent: '0.00', reserved: '0.00', available: '6700.00', currency: 'NGN' },
        rails: [{ rail: 'agentic-token', status: 'active', credentialFormats: ['card'] }],
      }),
    } as unknown as CardVault;
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const orderId = await placedOrder(true);
    // The order records a run that was interrupted after its allowance was minted.
    await db.setCardPayment(developerId, orderId, { status: 'paying', card_transaction: 'oi_1', started_at: Date.now() });
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const tooSoon = await payCard(orderId, { user_ref: 'photon:+2348000000000', retry: true });
    assert.equal(tooSoon.status, 200, JSON.stringify(tooSoon.body));
    assert.equal(tooSoon.body.status, 'pending');
    assert.match(String(tooSoon.body.next_step), /moments ago/);
    assert.equal(runs, 0, 'no run started inside the grace window');
    // After the grace window the explicit retry starts the run on the same allowance.
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault, cardRetryGraceMs: 0 });
    const retried = await payCard(orderId, { user_ref: 'photon:+2348000000000', retry: true });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    assert.equal(runs, 1);
  });

  it('leases a card run on the order so a second instance cannot start a parallel charge', async () => {
    const orderId = await placedOrder(true);
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, Date.now()), true);
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, Date.now()), false, 'a live lease belongs to one instance');
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, Date.now() + 61_000), true, 'an expired lease may be taken over');
  });

  it('extends a lease only for its owner and lets an expired one be taken over', async () => {
    const orderId = await placedOrder(true);
    const t = Date.now();
    // Card runs: the owner keeps renewing while alive; anyone else is refused.
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, t, 'owner_a'), true);
    assert.equal(await db.renewCardRun(developerId, orderId, 60_000, t + 30_000, 'owner_b'), false, 'another instance cannot extend a lease it does not hold');
    assert.equal(await db.renewCardRun(developerId, orderId, 60_000, t + 30_000, 'owner_a'), true);
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, t + 80_000, 'owner_b'), false, 'the renewed lease is still live');
    // Last renewal at t+30s holds it to t+90s; after that it may be taken.
    assert.equal(await db.renewCardRun(developerId, orderId, 60_000, t + 91_000, 'owner_a'), false, 'an expired lease cannot be renewed');
    assert.equal(await db.claimCardRun(developerId, orderId, 60_000, t + 91_000, 'owner_b'), true, 'an expired lease may be taken over');

    // Paying runs: one lease per order and kind, released by its owner only.
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, t, 'v1'), true);
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, t + 1, 'v2'), false, 'a live paying lease belongs to one instance');
    assert.equal(await db.renewOrderLease(orderId, 'pay', 120_000, t + 60_000, 'v2'), false, 'another instance cannot renew it');
    assert.equal(await db.renewOrderLease(orderId, 'pay', 120_000, t + 60_000, 'v1'), true);
    await db.releaseOrderLease(orderId, 'pay', 'v2');
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, t + 70_000, 'v2'), false, 'a release by a non-owner frees nothing');
    await db.releaseOrderLease(orderId, 'pay', 'v1');
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, t + 70_000, 'v2'), true, 'the owner’s release frees the lease at once');
  });

  it('leases a vault checkout on the order so a second instance cannot pay it in parallel', async () => {
    let starts = 0;
    const countingAdapter: MerchantAdapter = {
      ...paidAdapter(),
      startOrder: async () => {
        starts += 1;
        return { merchantOrderId: 'vault_1', url: 'https://www.chowdeck.com/checkout/' };
      },
    };
    await startFresh({ adapter: countingAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, Date.now(), 'other_instance'), true);
    const busy = await payVault(orderId);
    assert.equal(busy.status, 200, JSON.stringify(busy.body));
    assert.equal(busy.body.status, 'pending');
    assert.match(String(busy.body.next_step), /Another instance is paying this order/);
    assert.equal(starts, 0, 'no second checkout was placed while another instance holds the lease');
    // Once the other instance lets go, the same call pays the order and frees the lease.
    await db.releaseOrderLease(orderId, 'pay', 'other_instance');
    const paid = await payVault(orderId);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid');
    assert.equal(starts, 1);
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'placed');
    assert.equal(order.receipt, 'vault:vault_1');
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, Date.now(), 'second'), true, 'the lease is released when the call answers');
  });

  it('fails closed on a lease the store cannot record, for both paying routes', async () => {
    let starts = 0;
    let runs = 0;
    const countingAdapter: MerchantAdapter = {
      ...paidAdapter(),
      startOrder: async () => {
        starts += 1;
        return { merchantOrderId: 'vault_lease', url: 'https://www.chowdeck.com/checkout/' };
      },
      payByCard: async () => {
        runs += 1;
        return { kind: 'paid', transactionId: 'card_lease', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: countingAdapter, vault: vault(true) });
    const original = db.claimOrderLease.bind(db);
    db.claimOrderLease = async () => {
      throw new Error('database unavailable');
    };
    try {
      const cardOrder = await placedOrder(true);
      const card = await payCard(cardOrder);
      assert.equal(card.status, 200, JSON.stringify(card.body));
      assert.match(String(card.body.next_step), /Another instance is paying this order with the card right now/);
      const vaultOrder = await placedOrder(true);
      const vaultBusy = await payVault(vaultOrder);
      assert.equal(vaultBusy.status, 200, JSON.stringify(vaultBusy.body));
      assert.equal(vaultBusy.body.status, 'pending');
      assert.match(String(vaultBusy.body.next_step), /Another instance is paying this order/);
      assert.equal(runs, 0, 'no card run started on a lease that could not be recorded');
      assert.equal(starts, 0, 'no checkout placed on a lease that could not be recorded');
      // Nothing was charged, so both orders end failed and hold nothing.
      for (const unpaid of [cardOrder, vaultOrder]) {
        await db.recordEvent(developerId, unpaid, { type: 'failed', actor: 'merchant' }, { reason: 'the lease could not be recorded; nothing was charged' });
      }
    } finally {
      db.claimOrderLease = original;
    }
  });

  it('holds one order lease across pay_card and pay_vault so one order is never paid twice', async () => {
    let starts = 0;
    let runs = 0;
    const countingAdapter: MerchantAdapter = {
      ...paidAdapter(),
      startOrder: async () => {
        starts += 1;
        return { merchantOrderId: 'vault_shared', url: 'https://www.chowdeck.com/checkout/' };
      },
      payByCard: async () => {
        runs += 1;
        return { kind: 'paid', transactionId: 'card_shared', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: countingAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, Date.now(), 'other_instance'), true);
    const card = await payCard(orderId);
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.match(String(card.body.next_step), /Another instance is paying this order with the card right now/);
    const vaultBusy = await payVault(orderId);
    assert.equal(vaultBusy.status, 200, JSON.stringify(vaultBusy.body));
    assert.equal(vaultBusy.body.status, 'pending');
    assert.match(String(vaultBusy.body.next_step), /Another instance is paying this order/);
    assert.equal(runs, 0, 'no card run started while the order lease is held elsewhere');
    assert.equal(starts, 0, 'no vault checkout placed while the order lease is held elsewhere');
    await db.releaseOrderLease(orderId, 'pay', 'other_instance');
    const paid = await payVault(orderId);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid');
    assert.equal(starts, 1);
    assert.equal(await db.claimOrderLease(orderId, 'pay', 120_000, Date.now(), 'second'), true, 'the lease is released when the call answers');
  });

  it('asks for the person’s approval again when the store’s checkout states a new total, never charging the old approval', async () => {
    const current = parseMoney('6800.00', 'NGN');
    let starts = 0;
    const repricingAdapter: MerchantAdapter = {
      ...paidAdapter(),
      startOrder: async (request) => {
        starts += 1;
        if (request.approvedTotal !== undefined && request.approvedTotal.units !== current.units) {
          throw new CommerceError('approval_changed', 'the store’s checkout states a new total', { total: current, approved: request.approvedTotal });
        }
        return { merchantOrderId: 'vault_repriced', url: 'https://www.chowdeck.com/checkout/' };
      },
    };
    await startFresh({ adapter: repricingAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const asked = await payVault(orderId);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal(asked.body.status, 'awaiting_approval');
    assert.equal(asked.body.approval_required, true);
    assert.match(String(asked.body.approval_url), /\/approve\?order=/);
    const repriced = await db.order(developerId, orderId);
    assert.equal(repriced.total.units, 680000, 'the order follows the store’s new total');
    assert.equal(repriced.status, 'awaiting_user');
    assert.notEqual(repriced.approval?.termsHash, repriced.termsHash, 'the old approval no longer covers the new total');
    assert.equal(repriced.receipt, null);
    assert.equal(starts, 1, 'nothing was placed on the old approval');
    // The person approves the new total: the same call pays the order.
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'chl_repriced', verifiedAt: Date.now(), termsHash: repriced.termsHash },
    });
    const paid = await payVault(orderId);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, 'paid');
    assert.equal(starts, 2);
    const done = await db.order(developerId, orderId);
    assert.equal(done.status, 'placed');
    assert.equal(done.receipt, 'vault:vault_repriced');
  });

  it('stops a card run that lost its lease before anything is submitted', async () => {
    let submitted = false;
    const hookAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async (_order, _context, _vault, _item, _terms, hooks) => {
        await hooks?.onTransaction?.('card_lost_lease');
        submitted = true;
        return { kind: 'paid', transactionId: 'card_lost_lease', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: hookAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const original = db.renewCardRun.bind(db);
    (db as unknown as { renewCardRun: unknown }).renewCardRun = async () => false;
    try {
      await payCard(orderId);
      const settled = await settledCardPayment(orderId);
      assert.equal(settled.body.status, 'pending', 'a lease lost before submit is retryable, not a failed charge');
      assert.match(String(settled.body.reason), /another instance took over/);
      assert.match(String(settled.body.next_step), /Nothing was charged by this attempt/);
      assert.equal(submitted, false, 'nothing was submitted after the lease was lost');
      const order = await db.order(developerId, orderId);
      assert.equal(order.status, 'awaiting_user', 'the order stays open so the person can pay it again');
      assert.equal(order.receipt, null);
    } finally {
      (db as unknown as { renewCardRun: unknown }).renewCardRun = original;
    }
  });

  it('waits for the vault to confirm an approved repriced charge before recording the order paid', async () => {
    let vaultStatus: 'paid' | 'pending' | 'failed' = 'pending';
    const repricedVault: CardVault = { ...vault(true), status: async () => vaultStatus };
    const repricedAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => ({
        kind: 'paid',
        transactionId: 'card_repriced_wait',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        amount: parseMoney('6800.00', 'NGN'),
      }),
    };
    await startFresh({ adapter: repricedAdapter, vault: repricedVault });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const held = await settledCardPayment(orderId);
    assert.equal(held.body.approval_required, true, JSON.stringify(held.body));
    const latest = await db.order(developerId, orderId);
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'chl_wait', verifiedAt: Date.now(), termsHash: latest.termsHash },
    });
    // The person approved the new total, but the vault has not confirmed the
    // charge: the order is not marked paid on the approval alone.
    const unconfirmed = await payCard(orderId);
    assert.equal(unconfirmed.status, 200, JSON.stringify(unconfirmed.body));
    assert.equal(unconfirmed.body.status, 'pending');
    assert.match(String(unconfirmed.body.next_step), /still being confirmed/);
    const waiting = await db.order(developerId, orderId);
    assert.equal(waiting.status, 'awaiting_user', 'an unconfirmed charge is not recorded paid');
    assert.equal(waiting.receipt, null);
    // The vault confirms the charge: now the same order is recorded paid.
    vaultStatus = 'paid';
    const confirmed = await payCard(orderId);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, 'paid');
    const paid = await db.order(developerId, orderId);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, 'card:card_repriced_wait');
  });

  it('fails an approved repriced order when the vault says the charge failed', async () => {
    const repricedVault: CardVault = { ...vault(true), status: async () => 'failed' };
    const repricedAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => ({
        kind: 'paid',
        transactionId: 'card_repriced_failed',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        amount: parseMoney('6800.00', 'NGN'),
      }),
    };
    await startFresh({ adapter: repricedAdapter, vault: repricedVault });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const held = await settledCardPayment(orderId);
    assert.equal(held.body.approval_required, true, JSON.stringify(held.body));
    const latest = await db.order(developerId, orderId);
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'chl_failed', verifiedAt: Date.now(), termsHash: latest.termsHash },
    });
    const failed = await payCard(orderId);
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.status, 'failed');
    assert.match(String(failed.body.reason), /did not go through/);
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
  });

  it('starts one card run when two pay-card calls arrive together', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;
    const slowAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        await gate;
        return { kind: 'paid', transactionId: 'card_race', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: slowAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const [first, second] = await Promise.all([payCard(orderId), payCard(orderId)]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(runs, 1, 'the second call answered the run already starting instead of starting another');
    release();
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    assert.equal(runs, 1);
  });

  it('checks the order and its owner before answering a run that is already starting', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        await gate;
        return { kind: 'paid', transactionId: 'card_owner', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: slowAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const owner = 'photon:+2348000000000';
    // Hold the first call inside the claim window, after it took the order.
    const original = db.order.bind(db);
    let holdFirst = true;
    db.order = async (developerId: string, id: string) => {
      if (holdFirst) {
        holdFirst = false;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return original(developerId, id);
    };
    try {
      const first = payCard(orderId, { user_ref: owner });
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Someone else cannot read the starting run's state.
      const intruder = await payCard(orderId, { user_ref: 'photon:+2348999999999' });
      assert.equal(intruder.status, 404, JSON.stringify(intruder.body));
      assert.equal(intruder.body.error, 'not_found');
      // The owner can: the run is already starting.
      const seenByOwner = await payCard(orderId, { user_ref: owner });
      assert.equal(seenByOwner.status, 200, JSON.stringify(seenByOwner.body));
      assert.equal(seenByOwner.body.status, 'paying');
      const started = await first;
      assert.equal(started.status, 200, JSON.stringify(started.body));
      release();
      const paid = await settledCardPayment(orderId);
      assert.equal(paid.body.status, 'paid');
    } finally {
      delete (db as unknown as { order?: unknown }).order;
      release();
    }
  });

  it('keeps an unreadable intent pending until it expires or is cancelled, then starts a fresh run on retry', async () => {
    let mode: 'read-error' | 'active' | 'pending-verification' | 'future-expiry' | 'cancelled' | 'expired-status' | 'past-expiry' = 'read-error';
    let runs = 0;
    const runsByOrder = new Map<string, number>();
    const crossmintAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async (order) => {
        runs += 1;
        const count = (runsByOrder.get(order.id) ?? 0) + 1;
        runsByOrder.set(order.id, count);
        if (count === 1) return { kind: 'pending', transactionId: 'oi_1', approvalUrl: null };
        return { kind: 'paid', transactionId: 'oi_2', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'verification_required' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => {
        if (mode === 'read-error') throw new Error('Crossmint could not be reached');
        const amount = {};
        if (mode === 'active') return { orderIntentId: 'oi_1', status: 'active', amount, rails: [] };
        if (mode === 'pending-verification') return { orderIntentId: 'oi_1', status: 'pending_verification', amount, rails: [] };
        if (mode === 'future-expiry') return { orderIntentId: 'oi_1', status: 'active', amount, expiresAt: future, rails: [] };
        if (mode === 'cancelled') return { orderIntentId: 'oi_1', status: 'cancelled', amount, rails: [] };
        if (mode === 'expired-status') return { orderIntentId: 'oi_1', status: 'expired', amount, rails: [] };
        return { orderIntentId: 'oi_1', status: 'active', amount, expiresAt: new Date(Date.now() - 60_000).toISOString(), rails: [] };
      },
    } as unknown as CardVault;
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });

    // Every unreadable intent that has not expired or been cancelled is live:
    // the payment stays pending and no second run starts.
    const live = await placedOrder(true);
    await payCard(live);
    await settledCardPayment(live);
    assert.equal(runs, 1);
    for (const unreadable of ['active', 'pending-verification', 'future-expiry'] as const) {
      mode = unreadable;
      const read = await payCard(live);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.status, 'pending', `${unreadable} with unreadable amounts stays pending`);
      assert.equal(runs, 1, `${unreadable} never starts a second run`);
    }

    // Cancelled, expired by status, or past its expiry: nothing can charge, but
    // a fresh run is started only on the explicit retry flag.
    for (const dead of ['cancelled', 'expired-status', 'past-expiry'] as const) {
      mode = 'read-error';
      const orderId = await placedOrder(true);
      const prior: number = runs;
      await payCard(orderId);
      await settledCardPayment(orderId);
      assert.equal(runs, prior + 1, 'the first run is pending');
      mode = dead;
      const gated = await payCard(orderId);
      assert.equal(gated.status, 200, JSON.stringify(gated.body));
      assert.equal(gated.body.status, 'pending', `${dead} waits for the explicit retry`);
      assert.equal(gated.body.can_retry, true);
      assert.equal(runs, prior + 1, `${dead} never starts a fresh run without the retry flag`);
      const resumed = await payCard(orderId, { user_ref: 'photon:+2348000000000', retry: true });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      const paid = await settledCardPayment(orderId);
      assert.equal(paid.body.status, 'paid', `${dead} frees the order for a fresh run on retry`);
      assert.equal(runs, prior + 2);
    }
  });

  it('keeps a pending card payment pending while the intent is unreadable, reserving or spent, and pays once it clears', async () => {
    let mode: 'read-error' | 'unreadable' | 'reserved' | 'partial' | 'foreign' | 'spent' | 'over' | 'zero' = 'read-error';
    let runs = 0;
    const crossmintAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        if (runs > 1) return { kind: 'paid', transactionId: 'oi_1', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
        return { kind: 'pending', transactionId: 'oi_1', approvalUrl: null };
      },
    };
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'verification_required' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => {
        if (mode === 'read-error') throw new Error('Crossmint could not be reached');
        if (mode === 'unreadable') return { orderIntentId: 'oi_1', status: 'active', amount: {}, rails: [] };
        if (mode === 'reserved') {
          return { orderIntentId: 'oi_1', status: 'active', amount: { total: '6700.00', spent: '0.00', reserved: '6700.00', available: '0.00', currency: 'NGN' }, rails: [] };
        }
        if (mode === 'partial') {
          return { orderIntentId: 'oi_1', status: 'active', amount: { total: '6700.00', spent: '100.00', reserved: '0.00', available: '6600.00', currency: 'NGN' }, rails: [] };
        }
        if (mode === 'foreign') {
          return { orderIntentId: 'oi_1', status: 'active', amount: { total: '10.00', spent: '10.00', reserved: '0.00', available: '0.00', currency: 'USD' }, rails: [] };
        }
        if (mode === 'spent') {
          return { orderIntentId: 'oi_1', status: 'active', amount: { total: '6700.00', spent: '6700.00', reserved: '0.00', available: '0.00', currency: 'NGN' }, rails: [] };
        }
        if (mode === 'over') {
          return { orderIntentId: 'oi_1', status: 'active', amount: { total: '6700.00', spent: '7000.00', reserved: '0.00', available: '0.00', currency: 'NGN' }, rails: [] };
        }
        return { orderIntentId: 'oi_1', status: 'active', amount: { total: '6700.00', spent: '0.00', reserved: '0.00', available: '6700.00', currency: 'NGN' }, rails: [] };
      },
    } as unknown as CardVault;
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const orderId = await placedOrder(true);
    const started = await payCard(orderId);
    assert.equal(started.status, 200);
    const waiting = await settledCardPayment(orderId);
    assert.equal(waiting.body.status, 'pending');
    assert.equal(waiting.body.approval_url, undefined, 'the intent could not be read, so no link was minted');
    assert.equal(runs, 1);

    // The intent cannot be read: pending, not a second run.
    const readError = await payCard(orderId);
    assert.equal(readError.status, 200);
    assert.equal(readError.body.status, 'pending');
    assert.match(String(readError.body.next_step), /could not be read/);
    assert.equal(runs, 1, 'a read error never starts a second run');

    // A live intent whose amounts are unreadable may already be charging.
    mode = 'unreadable';
    const unreadable = await payCard(orderId);
    assert.equal(unreadable.body.status, 'pending');
    assert.equal(runs, 1);

    // Money held by the intent is a charge in flight.
    mode = 'reserved';
    const reserved = await payCard(orderId);
    assert.equal(reserved.body.status, 'pending');
    assert.equal(runs, 1);

    // A partial charge, or one in another currency, is not this order paid: it
    // stays pending rather than marking the order paid on any positive amount.
    mode = 'partial';
    const partial = await payCard(orderId);
    assert.equal(partial.body.status, 'pending');
    assert.equal((await db.order(developerId, orderId)).status, 'awaiting_user');
    mode = 'foreign';
    const foreign = await payCard(orderId);
    assert.equal(foreign.body.status, 'pending');
    assert.equal((await db.order(developerId, orderId)).status, 'awaiting_user');

    // The full total spent by the intent is recorded on the order rather than parking it.
    mode = 'spent';
    const reconciled = await payCard(orderId);
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.status, 'paid');
    assert.equal((await db.order(developerId, orderId)).status, 'paid');
    assert.equal(runs, 1, 'the charge the intent recorded was not charged a second time');

    // A charge above the approved total is still recorded as this order paid,
    // with the excess surfaced instead of hidden behind the total.
    const overOrder = await placedOrder(true);
    runs = 0;
    mode = 'read-error';
    await payCard(overOrder);
    await settledCardPayment(overOrder);
    mode = 'over';
    const over = await payCard(overOrder);
    assert.equal(over.status, 200, JSON.stringify(over.body));
    assert.equal(over.body.status, 'paid');
    assert.deepEqual(over.body.overcharged, { currency: 'NGN', units: 30000 }, 'the excess is stated in the order currency');
    assert.match(String(over.body.next_step), /more than this order/);
    assert.equal((await db.order(developerId, overOrder)).status, 'paid');
    assert.equal((await readOrder(overOrder)).body.card_payment.overcharged.units, 30000, 'the excess stays on the order');

    // Nothing charged and nothing held: the same order resumes with a fresh run.
    const secondOrder = await placedOrder(true);
    runs = 0;
    mode = 'read-error';
    await payCard(secondOrder);
    await settledCardPayment(secondOrder);
    assert.equal(runs, 1);
    mode = 'zero';
    const resumed = await payCard(secondOrder);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const paid = await settledCardPayment(secondOrder);
    assert.equal(paid.body.status, 'paid');
    assert.equal(runs, 2);
  });

  it('marks the order paid only after the rail says the card was charged', async () => {
    await startFresh({ adapter: paidAdapter(), vault: vault(true) });

    const orderId = await placedOrder(true);
    const started = await payCard(orderId);
    assert.equal(started.status, 200);
    // The run is answered at once: a store's checkout cannot be driven inside one
    // request, so the caller reads it back rather than being told it failed.
    assert.equal(started.body.status, 'paying');
    const result = await settledCardPayment(orderId);
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'paid');
    assert.equal(result.body.card_transaction, 'card_1');
    assert.deepEqual(result.body.filled, ['number', 'expiry', 'cvc']);
    assert.equal((await db.order(developerId, orderId)).status, 'paid');
    const read = await readOrder(orderId);
    assert.equal(read.body.status, 'paid');
    assert.equal(read.body.card_payment.status, 'paid');
  });

  it('keeps a failed card run terminal: the order says failed and asking again never starts another run', async () => {
    let runs = 0;
    const failing: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'failed', transactionId: 'card_declined' };
      },
    };
    await startFresh({ adapter: failing, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const failed = await settledCardPayment(orderId);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.status, 'failed');
    assert.equal(runs, 1);
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'failed');
    assert.match(String(order.failureReason), /card payment did not go through/);
    const again = await payCard(orderId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'failed');
    assert.equal(runs, 1, 'a terminal failure never starts another run');
    const read = await readOrder(orderId);
    assert.equal(read.body.status, 'failed');
    assert.equal(read.body.card_payment.status, 'failed');
  });

  it('records a card run that threw as a failed order, not one still awaiting payment', async () => {
    let runs = 0;
    const throwing: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        throw new Error('the card vault refused the card');
      },
    };
    await startFresh({ adapter: throwing, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const failed = await settledCardPayment(orderId);
    assert.equal(failed.body.status, 'failed');
    assert.equal(failed.body.reason, 'the card vault refused the card');
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.failureReason, 'the card vault refused the card');
    const again = await payCard(orderId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'failed');
    assert.equal(runs, 1, 'a terminal failure never starts another run');
    const read = await readOrder(orderId);
    assert.equal(read.body.status, 'failed');
    assert.equal(read.body.card_payment.status, 'failed');
  });

  it('never charges an order that is already paid when pay-card is asked again', async () => {
    let runs = 0;
    const counting: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'paid', transactionId: 'card_1', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: counting, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const paid = await settledCardPayment(orderId);
    assert.equal(paid.body.status, 'paid');
    assert.equal(runs, 1);
    const again = await payCard(orderId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'paid');
    assert.equal(runs, 1, 'a paid order is never charged a second time');
  });

  it('keeps a submitted run whose outcome was unreadable open, and reconciles it instead of claiming nothing was charged', async () => {
    let runs = 0;
    const unknownAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        throw new CommerceError('outcome_unknown', 'the card was submitted to the store but its outcome could not be read', {
          transaction_id: 'card_unknown_1',
          may_have_charged: true,
        });
      },
    };
    await startFresh({ adapter: unknownAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const started = await payCard(orderId);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const pending = await settledCardPayment(orderId);
    assert.equal(pending.body.status, 'pending');
    assert.equal(pending.body.outcome_unknown, true);
    assert.equal(pending.body.card_transaction, 'card_unknown_1');
    assert.match(String(pending.body.next_step), /reconcile/i);
    assert.equal((await db.order(developerId, orderId)).status, 'awaiting_user', 'an unknown outcome never fails the order');
    // The next call reconciles from the vault: the stub reports the transaction paid.
    const reconciled = await payCard(orderId);
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.status, 'paid');
    const paid = await db.order(developerId, orderId);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, 'card:card_unknown_1');
    assert.equal(runs, 1, 'reconciling reads the vault instead of charging again');
  });

  it('keeps an unconfirmed run pending, and fails it only when the vault says it failed', async () => {
    let runs = 0;
    let statusCalls = 0;
    let outcome: 'pending' | 'failed' = 'pending';
    const stuckVault: CardVault = {
      ...vault(true),
      status: async () => {
        statusCalls += 1;
        return outcome;
      },
    };
    const unknownAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        throw new CommerceError('outcome_unknown', 'the card was submitted but its outcome could not be read', {
          transaction_id: 'card_unknown_2',
          may_have_charged: true,
        });
      },
    };
    await startFresh({ adapter: unknownAdapter, vault: stuckVault });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const pending = await settledCardPayment(orderId);
    assert.equal(pending.body.status, 'pending');
    assert.equal(pending.body.outcome_unknown, true);
    // Asking again with retry reconciles first: a charge still in flight is never doubled.
    const again = await payCard(orderId, { user_ref: 'photon:+2348000000000', retry: true });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'pending');
    assert.equal(again.body.outcome_unknown, true);
    assert.equal(runs, 1, 'a charge still in flight is never doubled');
    assert.ok(statusCalls >= 1, 'the ask read the vault again');
    // The vault finally reports the transaction failed: nothing was charged.
    outcome = 'failed';
    const failed = await payCard(orderId, { user_ref: 'photon:+2348000000000', retry: true });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.status, 'failed');
    assert.match(String(failed.body.next_step), /fresh order/i);
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'failed');
    assert.equal(order.receipt, null);
    assert.equal(runs, 1, 'the failed reconcile never starts another run');
  });

  it('reconciles a run a restarted process left as paying, and reads the run back from the order', async () => {
    let runs = 0;
    const counting: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'paid', transactionId: 'card_restart', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: counting, vault: vault(true) });
    const orderId = await placedOrder(true);
    // The order records a run that was mid-payment when its process died.
    await db.setCardPayment(developerId, orderId, { status: 'paying', card_transaction: 'card_restart', started_at: Date.now() });
    // A fresh server process holds no run in memory: GET reads the order's record.
    await startFresh({ adapter: counting, vault: vault(true) });
    const read = await readCardPayment(orderId);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'pending');
    assert.equal(read.body.outcome_unknown, true);
    // The next pay_card reconciles it from the vault and records the charge.
    const reconciled = await payCard(orderId);
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.status, 'paid');
    const paid = await db.order(developerId, orderId);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.receipt, 'card:card_restart');
    assert.equal(runs, 0, 'the interrupted run is reconciled, not re-run');
  });

  it('surfaces a card run the order could not store, and never submits after it', async () => {
    let submitted = false;
    const hookAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async (_order, _context, _vault, _item, _terms, hooks) => {
        await hooks?.onTransaction?.('card_persist');
        submitted = true;
        return { kind: 'paid', transactionId: 'card_persist', injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true } };
      },
    };
    await startFresh({ adapter: hookAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    const original = db.setCardPayment.bind(db);
    (db as unknown as { setCardPayment: unknown }).setCardPayment = async () => {
      throw new Error('disk full');
    };
    try {
      await payCard(orderId);
      const settled = await settledCardPayment(orderId);
      assert.equal(settled.body.status, 'failed');
      assert.match(String(settled.body.reason), /could not be recorded/);
      assert.equal(submitted, false, 'nothing was submitted after the run could not be stored');
      assert.equal(settled.body.persisted, false);
      assert.match(String(settled.body.persistence_warning), /could not be saved/);
      const order = await db.order(developerId, orderId);
      assert.equal(order.status, 'failed');
      assert.equal(order.receipt, null);
    } finally {
      (db as unknown as { setCardPayment: unknown }).setCardPayment = original;
    }
  });

  it('keeps signed vault links off the stored order and mints them fresh on read', async () => {
    const crossmintAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => ({ kind: 'pending', transactionId: 'oi_1', approvalUrl: null }),
    };
    const crossmintVault = {
      id: 'crossmint' as const,
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => ({ transactionId: 'oi_1', nextAction: 'verification_required' }),
      placeholder: async () => ({ number: '4242424242424242', expMonth: '12', expYear: '2028', cvc: '123', injectionRef: 'oi_1' }),
      status: async () => 'pending',
      readIntent: async () => ({
        orderIntentId: 'oi_1',
        status: 'active',
        amount: { total: '6700.00', spent: '0.00', reserved: '0.00', available: '6700.00', currency: 'NGN' },
        rails: [{ rail: 'agentic-token', status: 'pending_verification', credentialFormats: ['card'] }],
      }),
    } as unknown as CardVault;
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const waiting = await settledCardPayment(orderId);
    assert.equal(waiting.body.status, 'pending');
    assert.match(String(waiting.body.approval_url), /\/crossmint\/verify\?/);
    const stored = await db.order(developerId, orderId);
    const storedCard = stored.cardPayment as Record<string, unknown>;
    assert.equal(storedCard.approval_url, undefined, 'the signed link is not persisted');
    assert.equal(storedCard.links_redacted, true);
    assert.equal(storedCard.approval_link, 'crossmint_verify');
    // A fresh process re-mints the link from the marker for its own origin.
    // The signature is the second the link was minted in, so wait past that
    // boundary or a same-second re-mint looks like a replay.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await startFresh({ adapter: crossmintAdapter, vault: crossmintVault });
    const read = await readCardPayment(orderId);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'pending');
    assert.match(String(read.body.approval_url), /\/crossmint\/verify\?.*intent=oi_1/);
    assert.notEqual(read.body.approval_url, waiting.body.approval_url, 'the link is minted fresh, not replayed');
    assert.equal(read.body.card_transaction, 'oi_1');
  });

  it('reads a pending run back from the order after a restart', async () => {
    let runs = 0;
    const pendingAdapter: MerchantAdapter = {
      ...paidAdapter(),
      payByCard: async () => {
        runs += 1;
        return { kind: 'pending', transactionId: 'card_pending_1', approvalUrl: 'https://vault.test/approve/card_pending_1' };
      },
    };
    await startFresh({ adapter: pendingAdapter, vault: vault(true) });
    const orderId = await placedOrder(true);
    await payCard(orderId);
    const pending = await settledCardPayment(orderId);
    assert.equal(pending.body.status, 'pending');
    assert.equal(pending.body.card_transaction, 'card_pending_1');
    // A fresh process answers the run the order recorded rather than starting another.
    await startFresh({ adapter: pendingAdapter, vault: vault(true) });
    const read = await readCardPayment(orderId);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.status, 'pending');
    assert.equal(read.body.card_transaction, 'card_pending_1');
    const again = await payCard(orderId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'pending');
    assert.equal(again.body.approval_url, 'https://vault.test/approve/card_pending_1');
    assert.equal(runs, 1, 'the recorded pending run is answered, not started again');
  });
});
