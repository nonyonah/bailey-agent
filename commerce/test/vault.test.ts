import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney } from '../src/core/money.ts';
import { DisabledVault, SapiomVault, vaultFromEnv } from '../src/payments/vault.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const purchase = {
  domain: 'www.jumia.com.ng',
  merchantName: 'Jumia',
  countryCode: 'NG',
  pageUrl: 'https://www.jumia.com.ng/checkout/summary/',
  total: naira('6700.00'),
  lineItems: [{ title: 'Generic Notebook A5', quantity: 1, unitAmount: '6700.00' }],
};

type Call = { url: string; body: unknown; headers: Record<string, string> };

function fakeFetch(handler: (url: string, body: unknown) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body, headers: (init.headers ?? {}) as Record<string, string> });
    const result = handler(String(url), body);
    return new Response(JSON.stringify(result.json), { status: result.status ?? 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('the card vault flag', () => {
  it('is off unless the environment turns it on', () => {
    assert.equal(vaultFromEnv({}).id, 'none');
    assert.equal(vaultFromEnv({ COMMERCE_CARD_VAULT: 'sapiom' }).id, 'none');
    assert.equal(vaultFromEnv({ COMMERCE_CARD_VAULT: 'sapiom', SAPIOM_USER_KEY: 'sk_test_' + 'k'.repeat(24) }).id, 'sapiom');
  });

  it('refuses to prepare anything while it is off', async () => {
    const vault = new DisabledVault();
    await assert.rejects(
      () => vault.prepare(purchase, naira('7000.00'), 'order-0'),
      (error: Error & { code?: string }) => error.code === 'merchant_unsupported',
    );
    assert.deepEqual(await vault.merchantCheck('www.jumia.com.ng'), { kind: 'unsupported', reason: 'vault_disabled' });
  });
});

describe('sapiom', () => {
  it('asks the vault whether a merchant is supported before choosing a checkout type', async () => {
    // The live body: the answer is named `status`, and a merchant without a published
    // manifest comes back unsupported with a reason beside it.
    const { impl, calls } = fakeFetch((url) =>
      url.includes('transaction-compatibility')
        ? { json: { merchant: { domain: 'www.jumia.com.ng' }, status: 'supported', reason: null, protocol: 'sapiom.manifest.v1', capabilities: ['browser_checkout'] } }
        : { json: {} },
    );
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    assert.deepEqual(await vault.merchantCheck('www.jumia.com.ng'), { kind: 'supported' });
    assert.match(calls[0]?.url ?? '', /transaction-compatibility\?domain=www\.jumia\.com\.ng/);
  });

  it('reads the unsupported answer the live API sends as unsupported', async () => {
    const { impl } = fakeFetch((url) =>
      url.includes('transaction-compatibility')
        ? { json: { merchant: { domain: 'jumia.com.ng' }, status: 'unsupported', reason: 'no_manifest', protocol: null, capabilities: [] } }
        : { json: {} },
    );
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    assert.deepEqual(await vault.merchantCheck('jumia.com.ng'), { kind: 'unsupported', reason: 'no_manifest' });
  });

  it('sends a browser checkout with the exact page total and the idempotency key', async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { id: 'txn_1', nextAction: { type: 'approval', url: 'https://vault.example/a', actor: 'human' } } }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    const prepared = await vault.prepare(purchase, naira('7000.00'), 'order-1');
    assert.equal(prepared.transactionId, 'txn_1');
    assert.equal(prepared.nextAction, 'approval');
    assert.equal(prepared.approvalUrl, 'https://vault.example/a');
    assert.equal(calls[0]?.headers['idempotency-key'], 'order-1');
    const body = calls[0]?.body as { purchase: { total: { amount: string; currency: string }; type: string } };
    assert.equal(body.purchase.type, 'browser_checkout');
    assert.deepEqual(body.purchase.total, { amount: '6700.00', currency: 'NGN' });
  });

  it('refuses a purchase above the approved ceiling before calling the vault', async () => {
    const { impl, calls } = fakeFetch(() => ({ json: {} }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    await assert.rejects(() => vault.prepare(purchase, naira('6000.00'), 'order-2'), (error: Error & { code?: string }) => error.code === 'spend_cap');
    assert.equal(calls.length, 0);
  });

  it('returns only placeholder fields, never real card data', async () => {
    const { impl } = fakeFetch(() => ({
      json: {
        nextAction: { type: 'payment_ready' },
        payment: {
          placeholder: { number: '4111111111111111', expMonth: '12', expYear: '2030', cvc: '123', injectionRef: 'inj_1' },
          billing: { postal_code: '101233', country: 'NG' },
          card: { number: '5060999999999999', cvv: '999' },
        },
      },
    }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    const placeholder = await vault.placeholder('txn_1', naira('6700.00'));
    assert.deepEqual(Object.keys(placeholder).sort(), ['cvc', 'expMonth', 'expYear', 'injectionRef', 'number']);
    assert.equal(placeholder.number, '4111111111111111');
    assert.ok(!JSON.stringify(placeholder).includes('5060999999999999'));
  });

  it('refuses a placeholder before the vault reaches payment_ready', async () => {
    const { impl } = fakeFetch(() => ({ json: { nextAction: { type: 'approval' } } }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    await assert.rejects(() => vault.placeholder('txn_1', naira('6700.00')), (error: Error & { code?: string }) => error.code === 'approval_required');
  });

  it('does not claim a browser checkout is paid on the processor’s word alone', async () => {
    const { impl } = fakeFetch(() => ({ json: { status: 'completed', nextAction: { type: 'completed' } } }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    assert.equal(await vault.status('txn_1'), 'paid');
    const waiting = fakeFetch(() => ({ json: { nextAction: { type: 'wait' } } }));
    assert.equal(await new SapiomVault('sk_test_' + 'k'.repeat(24), waiting.impl).status('txn_1'), 'pending');
    const unclear = fakeFetch(() => ({ json: {} }));
    assert.equal(await new SapiomVault('sk_test_' + 'k'.repeat(24), unclear.impl).status('txn_1'), 'unknown');
  });

  it('surfaces a vault refusal with its own message and never the key', async () => {
    const { impl } = fakeFetch(() => ({ status: 400, json: { error: 'budget_insufficient', message: 'over budget' } }));
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    await assert.rejects(
      () => vault.prepare(purchase, naira('7000.00'), 'order-3'),
      (error: Error & { code?: string; details?: Record<string, unknown> }) =>
        error.code === 'merchant_unsupported' && /over budget/.test(error.message) && !JSON.stringify(error.details).includes('sk_test_'),
    );
  });
});
