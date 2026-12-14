/**
 * Buying one thing: what the store sells, whether the vault can pay it, and
 * only then the checkout.
 *
 * The order of those three is the point of the test. A store with nothing
 * matching must fail before the vault is asked for anything, and a merchant the
 * vault cannot pay must fail before a checkout is opened that could not be
 * completed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError } from '../src/core/errors.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { buyAtUcpStore } from '../src/merchants/ucp/buy.ts';
import type { UcpProfile } from '../src/merchants/ucp/client.ts';
import type { MerchantCheck, SetupLinkInput, UcpPurchase, UcpPurchaseRequest, UcpPurchases } from '../src/payments/sapiom.ts';

const PROFILE: UcpProfile = {
  version: '2026-08-25',
  versions: ['2026-08-25'],
  endpoint: 'https://store.example/api/ucp/mcp',
  services: ['dev.ucp.shopping'],
  capabilities: ['dev.ucp.shopping.checkout'],
};

const ADDRESS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+2348012345678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
});

const PAID: UcpPurchase = { transactionId: 'tx_1', step: 'approval', nextAction: 'approval', approvalUrl: 'https://pay.sapiom.ai/a/1' };

class FakePurchases implements UcpPurchases {
  readonly id = 'sapiom' as const;
  readonly bought: UcpPurchaseRequest[] = [];
  readonly checked: string[] = [];
  #check: MerchantCheck;
  #answer: UcpPurchase;

  constructor(check: MerchantCheck = { supported: true, protocol: 'ucp' }, answer: UcpPurchase = PAID) {
    this.#check = check;
    this.#answer = answer;
  }

  async merchant(origin: string): Promise<MerchantCheck> {
    this.checked.push(origin);
    return this.#check;
  }

  async buy(request: UcpPurchaseRequest): Promise<UcpPurchase> {
    this.bought.push(request);
    return this.#answer;
  }

  async transaction(): Promise<UcpPurchase> {
    return this.#answer;
  }

  async setupLink(_input?: SetupLinkInput): Promise<{ url: string }> {
    return { url: 'https://pay.sapiom.ai/setup/x' };
  }
}

function catalog(products: unknown[]): { calls: { name: string; args: Record<string, unknown> }[]; fetchImpl: typeof fetch } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit = {}) => {
    const rpc = JSON.parse(String(init.body)) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: rpc.params.name, args: rpc.params.arguments });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { products } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const request = (extra: Record<string, unknown> = {}) => ({
  origin: 'https://store.example',
  profile: PROFILE,
  address: ADDRESS,
  agentProfile: 'https://bailey.example/.well-known/agent.json',
  idempotencyKey: 'idem-1',
  ...extra,
});

describe('buying at a UCP store', () => {
  it('finds what the person named and hands the store’s own variant to the vault', async () => {
    const { calls, fetchImpl } = catalog([
      {
        title: 'Indomie Instant Noodles Chicken 70 g x40',
        variants: [
          { id: '', price: { amount: 1, currency: 'NGN' } },
          { id: 'gid://shopify/ProductVariant/45490349506857', price: { amount: 1_220_000, currency: 'NGN' } },
        ],
      },
    ]);
    const payments = new FakePurchases();
    const bought = await buyAtUcpStore({ payments, fetchImpl }, request({ query: 'indomie' }));

    assert.equal(calls[0]?.name, 'search_catalog');
    assert.equal(payments.checked[0], 'https://store.example');
    assert.deepEqual(payments.bought[0]?.items, [{ id: 'gid://shopify/ProductVariant/45490349506857', quantity: 1 }]);
    assert.equal(payments.bought[0]?.currency, 'NGN');
    assert.equal(payments.bought[0]?.shipping.address.address_locality, 'Lekki');
    assert.equal(bought.items[0]?.title, 'Indomie Instant Noodles Chicken 70 g x40');
    assert.deepEqual(bought.items[0]?.price, { amount: 1_220_000, currency: 'NGN' });
    assert.equal(bought.transaction.transactionId, 'tx_1');
  });

  it('uses the ids a caller already has without asking the store again', async () => {
    const { calls, fetchImpl } = catalog([]);
    const payments = new FakePurchases();
    await buyAtUcpStore({ payments, fetchImpl }, request({ items: [{ id: 'variant-9', quantity: 3 }], currency: 'NGN' }));
    assert.deepEqual(calls, []);
    assert.deepEqual(payments.bought[0]?.items, [{ id: 'variant-9', quantity: 3 }]);
  });

  it('says the store has nothing rather than buying something else', async () => {
    const { fetchImpl } = catalog([]);
    const payments = new FakePurchases();
    await assert.rejects(
      () => buyAtUcpStore({ payments, fetchImpl }, request({ query: 'caviar' })),
      (error: unknown) => error instanceof CommerceError && error.code === 'not_found' && /caviar/.test(error.message),
    );
    assert.deepEqual(payments.bought, []);
  });

  it('refuses a merchant the vault cannot pay before opening a checkout', async () => {
    const { fetchImpl } = catalog([{ title: 'Kettle', variants: [{ id: 'v1' }] }]);
    const payments = new FakePurchases({ supported: false, protocol: 'ucp' });
    await assert.rejects(
      () => buyAtUcpStore({ payments, fetchImpl }, request({ query: 'kettle' })),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported' && /no way to pay/.test(error.message),
    );
    assert.deepEqual(payments.bought, []);
  });

  it('refuses a purchase that says nothing about what to buy', async () => {
    const { fetchImpl } = catalog([]);
    await assert.rejects(
      () => buyAtUcpStore({ payments: new FakePurchases(), fetchImpl }, request()),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input' && /what to buy/.test(error.message),
    );
  });
});
