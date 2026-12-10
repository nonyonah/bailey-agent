import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney } from '../src/core/money.ts';
import { AgentcardVault, DisabledVault, SapiomVault, vaultFromEnv } from '../src/payments/vault.ts';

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
    const raw = init.body === undefined ? '' : String(init.body);
    const body = raw && raw.trimStart().startsWith('{') ? JSON.parse(raw) : raw || null;
    calls.push({ url: String(url), body, headers: (init.headers ?? {}) as Record<string, string> });
    const result = handler(String(url), body);
    return new Response(JSON.stringify(result.json), { status: result.status ?? 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('the card vault flag', async () => {
  it('is off unless the environment turns it on', async () => {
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
    assert.equal(await vault.merchantCheck('www.jumia.com.ng'), 'unsupported');
  });
});

describe('sapiom', async () => {
  it('asks the vault whether a merchant is supported before choosing a checkout type', async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.includes('transaction-compatibility') ? { json: { compatibility: 'supported' } } : { json: {} },
    );
    const vault = new SapiomVault('sk_test_' + 'k'.repeat(24), impl);
    assert.equal(await vault.merchantCheck('www.jumia.com.ng'), 'supported');
    assert.match(calls[0]?.url ?? '', /transaction-compatibility\?domain=www\.jumia\.com\.ng/);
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

describe('the Agentcard vault', async () => {
  const userId = 'usr_3305e8868868f3665f6cb0ed';
  const tokenFetch = (route: (url: string) => { status?: number; json: unknown }) => fakeFetch((url) => {
    if (url.endsWith('/oauth/token')) return { json: { access_token: 'tok_live_1', expires_in: 3600 } };
    return route(url);
  });

  it('is selected only when the flag, the credentials and a connected user are all present', async () => {
    const base = { COMMERCE_CARD_VAULT: 'agentcard', AGENTCARD_CLIENT_ID: 'cid', AGENTCARD_CLIENT_SECRET: 'secret' };
    assert.equal(vaultFromEnv(base).id, 'none');
    assert.equal(vaultFromEnv({ ...base, AGENTCARD_USER_ID: userId }).id, 'agentcard');
    assert.equal(vaultFromEnv({ ...base, AGENTCARD_USER_ID: 'nobody' }).id, 'none');
  });

  it('issues a single-use card sized to the approved total, reusing one platform token', async () => {
    const { impl, calls } = tokenFetch(() => ({ json: { id: 'card_1', status: 'open', spend_limit_cents: 670000 } }));
    // ₦6,700 at ₦1,600/$ is $4.19; ten percent of headroom makes it 461 cents.
    const vault = new AgentcardVault('cid', 'secret', userId, impl, 1_600);
    const prepared = await vault.prepare(purchase, naira('7000.00'), 'order-9');
    await vault.prepare(purchase, naira('7000.00'), 'order-9');
    assert.equal(prepared.transactionId, 'card_1');
    assert.equal(prepared.nextAction, 'payment_ready');
    const tokenCalls = calls.filter((call) => call.url.endsWith('/oauth/token'));
    assert.equal(tokenCalls.length, 1, 'the token is cached across calls');
    const creates = calls.filter((call) => call.url.endsWith('/api/v2/cards'));
    assert.equal(creates.length, 2);
    const [first] = creates;
    assert.ok(first, 'a card was created');
    assert.deepEqual(first.body, { user_id: userId, amount_cents: 461, type: 'single_use' });
    assert.equal(first.headers['idempotency-key'], 'order-9');
    assert.equal(first.headers.authorization, 'Bearer tok_live_1');
  });

  it('sizes the card in dollars, with headroom for the issuer’s rate', async () => {
    const { impl, calls } = tokenFetch(() => ({ json: { id: 'card_1' } }));
    const vault = new AgentcardVault('cid', 'secret', userId, impl, 1_000);
    await vault.prepare({ ...purchase, total: naira('50000.00') }, naira('50000.00'), 'order-11');
    const create = calls.find((call) => call.url.endsWith('/api/v2/cards'));
    assert.ok(create, 'a card was created');
    // ₦50,000 at ₦1,000/$ is $50; ten percent headroom is 5,500 cents.
    assert.equal((create.body as { amount_cents: number }).amount_cents, 5500);
  });

  it('refuses to issue above the approved ceiling', async () => {
    const { impl, calls } = tokenFetch(() => ({ json: { id: 'card_1' } }));
    const vault = new AgentcardVault('cid', 'secret', userId, impl);
    await assert.rejects(
      () => vault.prepare(purchase, naira('6000.00'), 'order-10'),
      (error: Error & { code?: string }) => error.code === 'spend_cap',
    );
    assert.equal(calls.filter((call) => call.url.endsWith('/api/v2/cards')).length, 0);
  });

  it('reads credentials at the form and never invents a name', async () => {
    const { impl, calls } = tokenFetch(() => ({
      json: { number: '4242424242424242', exp_month: '11', exp_year: '2028', cvc: '123' },
    }));
    const vault = new AgentcardVault('cid', 'secret', userId, impl);
    const card = await vault.placeholder('card_1');
    assert.equal(card.number, '4242424242424242');
    assert.equal(card.expYear, '2028');
    assert.equal(card.injectionRef, 'card_1');
    assert.equal('name' in card, false);
    assert.ok(calls.some((call) => call.url.endsWith('/api/v2/cards/card_1/credentials')));
  });

  it('reads a closed card as charged only when the network used it', async () => {
    const paid = tokenFetch(() => ({ json: { status: 'closed', closed_reason: 'used' } }));
    assert.equal(await new AgentcardVault('cid', 'secret', userId, paid.impl).status('card_1'), 'paid');
    const declined = tokenFetch(() => ({ json: { status: 'closed', closed_reason: 'declined' } }));
    assert.equal(await new AgentcardVault('cid', 'secret', userId, declined.impl).status('card_1'), 'failed');
    const open = tokenFetch(() => ({ json: { status: 'open' } }));
    assert.equal(await new AgentcardVault('cid', 'secret', userId, open.impl).status('card_1'), 'pending');
  });

  it('treats a merchant that takes cards as supported', async () => {
    const { impl } = tokenFetch(() => ({ json: {} }));
    assert.equal(await new AgentcardVault('cid', 'secret', userId, impl).merchantCheck('www.jumia.com.ng'), 'supported');
  });
});
