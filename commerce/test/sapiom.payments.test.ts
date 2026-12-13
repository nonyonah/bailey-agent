/**
 * What we send to the vault to buy at a UCP store, and what we believe back.
 *
 * The vault drives the merchant's own checkout, so the request has to carry the
 * store's checkout as the store wants it — currency and line items, no payment
 * data — plus the address and contact the vault fills in. Every assertion here
 * is about that payload, because a store refusing it looks exactly like a card
 * problem from the outside.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError } from '../src/core/errors.ts';
import { readDeliveryAddress } from '../src/core/address.ts';
import { SapiomPurchases, purchasesFromEnv, shippingOf } from '../src/payments/sapiom.ts';

const KEY = 'sk_test_0123456789abcdef0123456789';

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fake(answer: { status?: number; body: unknown } | ((seen: Seen) => { status?: number; body: unknown }), seen: Seen[] = []) {
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const record: Seen = {
      url: String(url),
      method: String(init.method ?? 'GET'),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
    };
    seen.push(record);
    const resolved = typeof answer === 'function' ? answer(record) : answer;
    return new Response(JSON.stringify(resolved.body), {
      status: resolved.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return fetchImpl;
}

const ADDRESS = readDeliveryAddress({
  name: 'Nonso Onah',
  phone: '+234 801 234 5678',
  street: '12 Admiralty Way',
  city: 'Lekki',
  state: 'Lagos',
  postal_code: '106104',
  email: 'shopper@example.com',
});

describe('an address as the protocol wants it', () => {
  it('splits the person’s name and keeps the numbers as typed', () => {
    const shipping = shippingOf(ADDRESS);
    assert.equal(shipping.address.first_name, 'Nonso');
    assert.equal(shipping.address.last_name, 'Onah');
    assert.equal(shipping.address.street_address, '12 Admiralty Way');
    assert.equal(shipping.address.address_locality, 'Lekki');
    assert.equal(shipping.address.address_region, 'Lagos');
    assert.equal(shipping.address.address_country, 'NG');
    assert.equal(shipping.contact?.phone_number, '+2348012345678');
    assert.equal(shipping.contact?.email, 'shopper@example.com');
  });

  it('takes a one-word name as a first name and invents no last one', () => {
    const shipping = shippingOf(readDeliveryAddress({ name: 'Nonso', phone: '+2348012345678', street: '1 Way', city: 'Lekki', state: 'Lagos' }));
    assert.equal(shipping.address.first_name, 'Nonso');
    assert.equal('last_name' in shipping.address, false);
    assert.equal(shipping.address.address_country, 'NG');
  });
});

describe('reading a delivery address a caller sent', () => {
  it('refuses a phone without a country code', () => {
    assert.throws(
      () => readDeliveryAddress({ name: 'Nonso', phone: '08012345678', street: '1 Way', city: 'Lekki', state: 'Lagos' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input' && /country code/.test(error.message),
    );
  });

  it('refuses a country that is not two letters', () => {
    assert.throws(
      () => readDeliveryAddress({ name: 'Nonso', phone: '+2348012345678', street: '1 Way', city: 'Lekki', state: 'Lagos', country: 'Nigeria' }),
      (error: unknown) => error instanceof CommerceError && /two-letter/.test(error.message),
    );
  });

  it('refuses an address with no street', () => {
    assert.throws(
      () => readDeliveryAddress({ name: 'Nonso', phone: '+2348012345678', city: 'Lekki', state: 'Lagos' }),
      (error: unknown) => error instanceof CommerceError && /street/.test(error.message),
    );
  });
});

describe('buying at a UCP store through the vault', () => {
  it('sends the store’s own checkout, the address and the same idempotency key', async () => {
    const seen: Seen[] = [];
    const vault = new SapiomPurchases(KEY, fake({
      status: 201,
      body: {
        id: 'tx_1',
        nextAction: { type: 'approval', actor: 'human', url: 'https://pay.sapiom.ai/approve/tx_1' },
        purchase: { type: 'ucp_checkout', total: { amount: '12200.00', currency: 'NGN' } },
        order: null,
      },
    }, seen));

    const bought = await vault.buy({
      origin: 'https://www.supermart.ng',
      name: 'Supermart',
      countryCode: 'NG',
      currency: 'NGN',
      items: [{ id: 'gid://shopify/ProductVariant/1', quantity: 2 }],
      shipping: shippingOf(ADDRESS),
      idempotencyKey: 'idem-1',
    });

    assert.equal(seen.length, 1);
    const sent = seen[0] as Seen;
    assert.equal(sent.url, 'https://api.sapiom.ai/v1/transactions');
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers['x-api-key'], KEY);
    assert.equal(sent.headers['idempotency-key'], 'idem-1');
    const purchase = sent.body.purchase as Record<string, unknown>;
    assert.equal(purchase.type, 'ucp_checkout');
    assert.deepEqual(purchase.merchant, { origin: 'https://www.supermart.ng', name: 'Supermart', countryCode: 'NG' });
    assert.deepEqual(purchase.checkout, {
      currency: 'NGN',
      line_items: [{ item: { id: 'gid://shopify/ProductVariant/1' }, quantity: 2 }],
    });
    // No buyer in the checkout: Sapiom fills the contact from `shipping`.
    assert.equal('buyer' in (purchase.checkout as Record<string, unknown>), false);
    assert.equal(((sent.body.shipping as Record<string, unknown>).address as Record<string, unknown>).address_country, 'NG');
    assert.deepEqual(sent.body.funding, { source: 'external_card' });

    assert.equal(bought.step, 'approval');
    assert.equal(bought.approvalUrl, 'https://pay.sapiom.ai/approve/tx_1');
    assert.deepEqual(bought.total, { amount: '12200.00', currency: 'NGN' });
    assert.equal(bought.order, undefined);
  });

  it('reports the merchant’s own confirmation as the purchase', async () => {
    const vault = new SapiomPurchases(KEY, fake({
      status: 201,
      body: {
        id: 'tx_2',
        nextAction: { type: 'closed' },
        order: { outcome: 'confirmed', id: 'gid://shopify/Order/9', label: '#1008', permalinkUrl: 'https://supermart.ng/orders/9' },
      },
    }));

    const bought = await vault.buy({
      origin: 'https://supermart.ng',
      currency: 'NGN',
      items: [{ id: 'v1', quantity: 1 }],
      shipping: shippingOf(ADDRESS),
      idempotencyKey: 'idem-2',
    });
    assert.equal(bought.step, 'closed');
    assert.equal(bought.order?.outcome, 'confirmed');
    assert.equal(bought.order?.label, '#1008');
  });

  it('turns a store’s refusal into what to fix', async () => {
    const vault = new SapiomPurchases(KEY, fake({ status: 400, body: { code: 'field_required', message: 'checkout.currency is required', field: 'checkout.currency' } }));
    await assert.rejects(
      () => vault.buy({ origin: 'https://supermart.ng', currency: 'NGN', items: [{ id: 'v1', quantity: 1 }], shipping: shippingOf(ADDRESS), idempotencyKey: 'idem-3' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input' && error.details.field === 'checkout.currency',
    );
  });

  it('says a person has no card yet as an approval, not a failure', async () => {
    const vault = new SapiomPurchases(KEY, fake({ status: 400, body: { code: 'no_saved_card', message: 'No saved card can pay for this transaction.' } }));
    await assert.rejects(
      () => vault.buy({ origin: 'https://supermart.ng', currency: 'NGN', items: [{ id: 'v1', quantity: 1 }], shipping: shippingOf(ADDRESS), idempotencyKey: 'idem-4' }),
      (error: unknown) =>
        error instanceof CommerceError &&
        error.code === 'approval_required' &&
        error.details.vault_code === 'no_saved_card',
    );
  });

  it('asks the merchant check about the domain, not the www host', async () => {
    const seen: Seen[] = [];
    const vault = new SapiomPurchases(KEY, fake({ body: { status: 'supported', protocol: { name: 'ucp' } } }, seen));
    const check = await vault.merchant('https://www.supermart.ng');
    assert.deepEqual(check, { supported: true, protocol: 'ucp' });
    assert.match(seen[0]?.url ?? '', /transaction-compatibility\?domain=supermart\.ng$/);
  });

  it('reads a merchant the vault cannot pay as unsupported with no protocol', async () => {
    const vault = new SapiomPurchases(KEY, fake({ body: { status: 'unsupported', protocol: null } }));
    assert.deepEqual(await vault.merchant('https://konga.com'), { supported: false, protocol: null });
  });

  it('mints the setup page where a person adds a card', async () => {
    const seen: Seen[] = [];
    const vault = new SapiomPurchases(KEY, fake({ status: 201, body: { url: 'https://pay.sapiom.ai/setup/abc' } }, seen));
    const link = await vault.setupLink({ email: 'shopper@example.com', budget: { value: '200.00', currency: 'USD' }, minutes: 45 });
    assert.equal(link.url, 'https://pay.sapiom.ai/setup/abc');
    assert.equal(seen[0]?.url, 'https://api.sapiom.ai/v1/payment-cards/setup-links');
    assert.deepEqual(seen[0]?.body, {
      cardholderEmail: 'shopper@example.com',
      expiresInMinutes: 45,
      budget: { amount: { value: '200.00', currency: 'USD' } },
    });
  });

  it('reads a transaction by id rather than sending the purchase again', async () => {
    const seen: Seen[] = [];
    const vault = new SapiomPurchases(KEY, fake({ body: { id: 'tx_5', nextAction: { type: 'payment_ready' }, order: { outcome: 'unknown' } } }, seen));
    const found = await vault.transaction('tx_5');
    assert.equal(seen[0]?.url, 'https://api.sapiom.ai/v1/transactions/tx_5');
    assert.equal(seen[0]?.method, 'GET');
    assert.equal(found.step, 'payment_ready');
    assert.equal(found.order?.outcome, 'unknown');
  });

  it('is absent until an operator sets a user key', () => {
    assert.equal(purchasesFromEnv({}), null);
    assert.ok(purchasesFromEnv({ SAPIOM_USER_KEY: KEY }) instanceof SapiomPurchases);
  });
});
