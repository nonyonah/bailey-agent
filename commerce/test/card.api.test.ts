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
  daily: parseMoney('200000.00', 'NGN'),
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

function startServer(options: { adapter: MerchantAdapter; vault?: CardVault }) {
  const registry = { get: () => options.adapter } as unknown as AdapterRegistry;
  const server = createApiServer({
    store: db,
    registry,
    userSalt,
    approvalSecret,
    reviewBaseUrl: 'https://review.bailey.test/approve',
    caps: () => caps,
    ...(options.vault ? { vault: options.vault } : {}),
  });
  return server;
}

async function placedOrder(approved: boolean): Promise<string> {
  const created = await db.createOrder(
    {
      developerId,
      merchant: 'chowdeck',
      quoteId: 'qte_' + 'a'.repeat(24),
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

async function startFresh(options: { adapter: MerchantAdapter; vault?: CardVault }) {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  server = startServer(options);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function payCard(orderId: string) {
  const response = await fetch(`${base}/v1/orders/${orderId}/pay-card`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: '{}',
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Where the run started by payCard stands, read the way a caller polls it. */
async function readCardPayment(orderId: string) {
  const response = await fetch(`${base}/v1/orders/${orderId}/pay-card`, { headers: { 'x-api-key': apiKey } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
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
  });
});
