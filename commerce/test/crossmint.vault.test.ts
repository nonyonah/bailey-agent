/**
 * Crossmint Agent Cards: the order-intent client, the user JWT, and the vault.
 *
 * A fixture server stands in for Crossmint so the tests cover the parts that
 * break: the client key and user JWT on every call, the rail choice (a card
 * network token before the encrypted-card fallback), the encrypted card
 * decrypting to the real card, the errors that mean "ask the person" versus
 * "not configured", and the status mapping a checkout polls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, CompactEncrypt, jwtVerify } from 'jose';
import { generateKeyPairSync } from 'node:crypto';
import {
  cardRailReady,
  CrossmintOrderIntentsClient,
  CrossmintVault,
  crossmintEncryptionPublicKey,
  decryptCrossmintCard,
  intentCharge,
  intentChargeExcess,
  intentLive,
  intentPaidInFull,
  pendingCardRail,
  pickCardRail,
  type CrossmintOrderIntent,
} from '../src/payments/crossmint.ts';
import { mintCardConsent } from '../src/core/consent.ts';
import { crossmintJwks, signCrossmintJwt } from '../src/payments/crossmintjwt.ts';
import { DisabledVault, vaultFromEnv } from '../src/payments/vault.ts';
import { CommerceError } from '../src/core/errors.ts';
import { moneyFromUnits } from '../src/core/money.ts';

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const signing = rsa();
const encryption = rsa();
const SIGNING_PEM = signing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ENCRYPTION_PEM = encryption.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

async function fixture(
  handler: (call: Recorded, response: ServerResponse) => void | Promise<void>,
): Promise<{ origin: string; calls: Recorded[]; close: () => Promise<void> }> {
  const calls: Recorded[] = [];
  const server: Server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const call: Recorded = {
        method: request.method ?? 'GET',
        path: request.url ?? '/',
        headers: request.headers,
        body: raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown),
      };
      calls.push(call);
      void Promise.resolve(handler(call, response)).catch(() => {
        response.writeHead(500);
        response.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function intent(overrides: Partial<CrossmintOrderIntent> = {}): CrossmintOrderIntent {
  return {
    orderIntentId: 'oi_1',
    paymentMethodId: 'pm_1',
    status: 'active',
    amount: { total: '42.50', spent: '0.00', reserved: '0.00', available: '42.50', currency: 'USD' },
    merchant: { name: 'Example Shop', url: 'https://shop.example.com', countryCode: 'US' },
    rails: [
      { rail: 'agentic-token', provider: 'vic', status: 'active', credentialFormats: ['card', 'network-token'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ],
    ...overrides,
  };
}

const CARD = { number: '4242424242424242', expirationMonth: 12, expirationYear: 2030, cvc: '123' };

async function encryptedCard(card = CARD): Promise<string> {
  const jwk = crossmintEncryptionPublicKey(ENCRYPTION_PEM);
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', ext: true },
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
  return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(card)))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', typ: 'JWE' })
    .encrypt(key);
}

describe('Crossmint user JWT', () => {
  it('signs an RS256 token Crossmint can verify against our JWKS', async () => {
    const token = signCrossmintJwt({
      projectId: 'proj_123',
      privateKey: SIGNING_PEM,
      userId: 'user_hash_abc',
      kid: 'key_1',
      now: 1_800_000_000_000,
    });
    const jwks = crossmintJwks(SIGNING_PEM, 'key_1');
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0]!.kid, 'key_1');
    assert.equal(jwks.keys[0]!.alg, 'RS256');
    assert.equal(jwks.keys[0]!.use, 'sig');
    const verified = await jwtVerify(token, createLocalJWKSet(jwks as never), {
      issuer: 'proj_123',
      audience: 'crossmint.com',
    });
    assert.equal(verified.payload.sub, 'user_hash_abc');
    assert.equal(verified.payload.exp, 1_800_000_600);
    assert.equal(verified.protectedHeader.alg, 'RS256');
    assert.equal(verified.protectedHeader.kid, 'key_1');
  });

  it('refuses to sign without a project id or a user', () => {
    assert.throws(
      () => signCrossmintJwt({ projectId: '', privateKey: SIGNING_PEM, userId: 'u' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
    assert.throws(
      () => signCrossmintJwt({ projectId: 'proj_123', privateKey: SIGNING_PEM, userId: ' ' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
  });
});

describe('CrossmintOrderIntentsClient', () => {
  it('creates an order intent with the client key and the user JWT', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent());
        return;
      }
      json(response, 404, { message: 'not found' });
    });
    try {
      const client = new CrossmintOrderIntentsClient({ clientKey: 'ck_1', origin: 'https://bailey.example', baseUrl: server.origin });
      const created = await client.createOrderIntent('jwt_1', {
        paymentMethodId: 'pm_1',
        amount: { value: '42.50', currency: 'usd' },
        merchant: { name: 'Example Shop', url: 'https://shop.example.com', countryCode: 'US' },
        description: 'Example Shop',
        expiresAt: '2026-12-27T10:15:00.000Z',
      });
      assert.equal(created.orderIntentId, 'oi_1');
      assert.equal(created.rails.length, 2);
      const call = server.calls[0]!;
      assert.equal(call.headers['x-api-key'], 'ck_1');
      assert.equal(call.headers['origin'], 'https://bailey.example');
      assert.equal(call.headers.authorization, 'Bearer jwt_1');
      assert.deepEqual(call.body, {
        paymentMethodId: 'pm_1',
        amount: { value: '42.50', currency: 'USD' },
        merchant: { name: 'Example Shop', url: 'https://shop.example.com', countryCode: 'US' },
        description: 'Example Shop',
        expiresAt: '2026-12-27T10:15:00.000Z',
      });
    } finally {
      await server.close();
    }
  });

  it('mints a card-network credential without a public key and an encrypted card with one', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        const body = call.body as { rail: string };
        json(
          response,
          200,
          body.rail === 'encrypted-card'
            ? { id: 'cred_2', rail: 'encrypted-card', amount: { value: '42.50', currency: 'USD' }, credential: { format: 'card', value: 'jwe.compact.string' } }
            : { id: 'cred_1', rail: 'agentic-token', provider: 'vic', amount: { value: '42.50', currency: 'USD' }, credential: { format: 'card', value: CARD } },
        );
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintOrderIntentsClient({ clientKey: 'ck_1', origin: 'https://bailey.example', baseUrl: server.origin });
      const network = await client.mintCredential('jwt_1', 'oi_1', {
        rail: 'agentic-token',
        provider: 'vic',
        amount: { value: '42.50', currency: 'USD' },
      });
      assert.equal(network.id, 'cred_1');
      assert.deepEqual(server.calls[0]!.body, {
        rail: 'agentic-token',
        provider: 'vic',
        amount: { value: '42.50', currency: 'USD' },
        credential: { format: 'card' },
      });

      const publicKey = crossmintEncryptionPublicKey(ENCRYPTION_PEM);
      const encrypted = await client.mintCredential('jwt_1', 'oi_1', {
        rail: 'encrypted-card',
        amount: { value: '42.50', currency: 'USD' },
        publicKey,
      });
      assert.equal(encrypted.credential.value, 'jwe.compact.string');
      assert.deepEqual(server.calls[1]!.body, {
        rail: 'encrypted-card',
        amount: { value: '42.50', currency: 'USD' },
        credential: { format: 'card', publicKey },
      });
    } finally {
      await server.close();
    }
  });

  it('maps the errors that need a person or a configuration change', async () => {
    const server = await fixture((call, response) => {
      if (call.path === '/order-intents/oi_cvc/credentials') {
        json(response, 409, { error: true, code: 'ORDER_INTENT_CVC_RECOLLECTION_REQUIRED', message: 'Re-enter the card security code' });
        return;
      }
      if (call.path === '/order-intents/oi_addon/credentials') {
        json(response, 403, { error: true, code: 'project:addon.required', message: 'Encrypted card access is not enabled' });
        return;
      }
      json(response, 401, { error: true, code: 'unauthorized', message: 'Invalid JWT' });
    });
    try {
      const client = new CrossmintOrderIntentsClient({ clientKey: 'ck_1', origin: 'https://bailey.example', baseUrl: server.origin });
      await assert.rejects(
        () => client.mintCredential('jwt_1', 'oi_cvc', { rail: 'encrypted-card', amount: { value: '1.00', currency: 'USD' } }),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'approval_required');
          assert.equal(error.details.crossmintCode, 'ORDER_INTENT_CVC_RECOLLECTION_REQUIRED');
          return true;
        },
      );
      await assert.rejects(
        () => client.mintCredential('jwt_1', 'oi_addon', { rail: 'encrypted-card', amount: { value: '1.00', currency: 'USD' } }),
        (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
      );
      await assert.rejects(
        () => client.getOrderIntent('jwt_1', 'oi_other'),
        (error: unknown) => error instanceof CommerceError && error.code === 'unauthorized',
      );
    } finally {
      await server.close();
    }
  });
});

describe('Crossmint rail choice', () => {
  it('prefers an active card-network rail and falls back to the encrypted card', () => {
    assert.equal(pickCardRail(intent())?.rail, 'agentic-token');
    const encryptedOnly = intent({
      rails: [
        { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
        { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
      ],
    });
    assert.equal(pickCardRail(encryptedOnly)?.rail, 'encrypted-card');
    const pendingOnly = intent({
      rails: [{ rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] }],
    });
    assert.equal(pickCardRail(pendingOnly), null);
    assert.equal(pendingCardRail(pendingOnly)?.rail, 'agentic-token');
    assert.equal(pendingCardRail(intent()), null);
  });

  it('never treats the encrypted-card fallback as ready while a network rail waits for verification', () => {
    const pendingWithFallback = intent({
      rails: [
        { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
        { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
      ],
    });
    assert.equal(pickCardRail(pendingWithFallback)?.rail, 'encrypted-card');
    assert.equal(cardRailReady(pendingWithFallback), false, 'the fallback would charge without the passkey approval');
    assert.equal(cardRailReady(intent()), true);
    assert.equal(cardRailReady(intent({ rails: [{ rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] }] })), true);
    // With the person's passkey approval over the order already given, the
    // encrypted card can carry the charge instead of asking the network again.
    assert.equal(cardRailReady(pendingWithFallback, { passkeyApproved: true, encryptedCard: true }), true);
    assert.equal(cardRailReady(pendingWithFallback, { passkeyApproved: true, encryptedCard: false }), false, 'no key, no encrypted card');
    assert.equal(cardRailReady(pendingWithFallback, { passkeyApproved: false, encryptedCard: true }), false, 'no approval, no fallback');
    const pendingOnly = intent({
      rails: [{ rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] }],
    });
    assert.equal(cardRailReady(pendingOnly, { passkeyApproved: true, encryptedCard: true }), false, 'nothing but the network rail to charge with');
  });

  it('reads spent and reserved defensively and never treats an unreadable amount as zero', () => {
    assert.deepEqual(intentCharge(intent()), { spent: 0, reserved: 0 });
    assert.deepEqual(intentCharge(intent({ amount: { total: '10.00', spent: '10.00', reserved: '0.00', available: '0.00', currency: 'USD' } })), { spent: 10, reserved: 0 });
    assert.deepEqual(intentCharge(intent({ amount: { total: '10.00', spent: 0, reserved: 2.5, available: '7.50', currency: 'USD' } as never })), { spent: 0, reserved: 2.5 });
    assert.deepEqual(intentCharge(intent({ amount: { spent: { value: '3.00' }, reserved: { value: '0.00' } } as never })), { spent: 3, reserved: 0 });
    assert.equal(intentCharge(intent({ amount: {} as never })), null);
    assert.equal(intentCharge(intent({ amount: { spent: 'three', reserved: '0.00' } as never })), null);
    assert.equal(intentCharge(intent({ amount: undefined as never })), null);
    assert.equal(intentCharge(null), null);
  });

  it('counts a charge as paid in full only in the order currency and covering its total', () => {
    const expected = moneyFromUnits(4250, 'USD');
    const withAmount = (amount: Record<string, unknown>) => intent({ amount: { total: '42.50', spent: '0.00', reserved: '0.00', available: '42.50', currency: 'USD', ...amount } as never });
    assert.equal(intentPaidInFull(withAmount({ spent: '42.50' }), expected), true);
    assert.equal(intentPaidInFull(withAmount({ spent: '50.00' }), expected), true, 'more than the total covers it');
    assert.equal(intentPaidInFull(withAmount({ spent: '42.49' }), expected), false, 'a partial charge is not the order paid');
    assert.equal(intentPaidInFull(withAmount({ spent: '42.50', currency: 'NGN' }), expected), false, 'another currency is not the order paid');
    assert.equal(intentPaidInFull(withAmount({ spent: '0.00' }), expected), false);
    assert.equal(intentPaidInFull(null, expected), false);
  });

  it('names the excess when the card spent more than the order total, in the order currency only', () => {
    const expected = moneyFromUnits(4250, 'USD');
    const withAmount = (amount: Record<string, unknown>) => intent({ amount: { total: '42.50', spent: '0.00', reserved: '0.00', available: '42.50', currency: 'USD', ...amount } as never });
    assert.equal(intentChargeExcess(withAmount({ spent: '42.50' }), expected), null, 'the exact total is not an overcharge');
    assert.equal(intentChargeExcess(withAmount({ spent: '42.49' }), expected), null, 'a partial charge is not an overcharge');
    assert.equal(intentChargeExcess(withAmount({ spent: '50.00' }), expected), 750, 'the excess is in the total currency minor units');
    assert.equal(intentChargeExcess(withAmount({ spent: '50.00', currency: 'NGN' }), expected), null, 'another currency is not this order overcharged');
    assert.equal(intentChargeExcess(withAmount({ spent: '0.00' }), expected), null);
    assert.equal(intentChargeExcess(null, expected), null);
  });

  it('treats every intent that has not expired or been cancelled as live', () => {
    const at = 1_800_000_000_000;
    assert.equal(intentLive(intent(), at), true, 'an active intent with no expiry is live');
    assert.equal(intentLive(intent({ status: 'pending_verification' }), at), true, 'any other open status is live too');
    assert.equal(intentLive(intent({ status: 'cancelled' }), at), false);
    assert.equal(intentLive(intent({ status: 'expired' }), at), false);
    assert.equal(intentLive(intent({ expiresAt: new Date(at + 60_000).toISOString() }), at), true);
    assert.equal(intentLive(intent({ expiresAt: new Date(at - 1).toISOString() }), at), false, 'a passed expiry is not live');
    assert.equal(intentLive(intent({ expiresAt: 'not a date' }), at), true, 'an unreadable expiry leaves the open status standing');
    assert.equal(intentLive(null, at), false);
  });
});

describe('CrossmintVault', () => {
  const CONSENT_SECRET = 'v'.repeat(40);
  /** A signed consent for one exact total, the way the API mints one for an approved order. */
  function consentFor(
    total: ReturnType<typeof moneyFromUnits>,
    options: { secret?: string; now?: number; orderId?: string; termsHash?: string; userRefHash?: string } = {},
  ) {
    const at = options.now ?? Date.now();
    return mintCardConsent({
      secret: options.secret ?? CONSENT_SECRET,
      order: {
        id: options.orderId ?? 'ord_1',
        termsHash: options.termsHash ?? 'h'.repeat(43),
        userRefHash: options.userRefHash ?? 'user_hash_abc',
        total,
        approval: { challengeId: 'passkey_1', verifiedAt: at, termsHash: options.termsHash ?? 'h'.repeat(43) },
      },
      now: at,
    })!;
  }

  function vaultFor(
    origin: string,
    options: { paymentMethod?: string | null; privateKey?: string; consentSecret?: string | null; now?: () => number } = {},
  ) {
    return new CrossmintVault({
      clientKey: 'ck_1',
      origin: 'https://bailey.example',
      baseUrl: origin,
      jwtFor: (userRefHash) => signCrossmintJwt({ projectId: 'proj_123', privateKey: SIGNING_PEM, userId: userRefHash }),
      paymentMethodFor: () => (options.paymentMethod === undefined ? 'pm_1' : options.paymentMethod),
      ...(options.consentSecret === null ? {} : { consentSecret: options.consentSecret ?? CONSENT_SECRET }),
      ...(options.privateKey ? { privateKey: options.privateKey } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }

  const purchase = {
    domain: 'shop.example.com',
    merchantName: 'Example Shop',
    countryCode: 'US',
    pageUrl: 'https://shop.example.com/checkout',
    total: moneyFromUnits(4250, 'USD'),
    lineItems: [{ title: 'Sticker pack', quantity: 1, unitAmount: '42.50' }],
    userRefHash: 'user_hash_abc',
    orderId: 'ord_1',
    termsHash: 'h'.repeat(43),
  };

  it('creates an order intent for the merchant and the exact total', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent());
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      const prepared = await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.deepEqual(prepared, { transactionId: 'oi_1', nextAction: 'payment_ready', rail: 'agentic-token' });
      const body = server.calls[0]!.body as Record<string, unknown>;
      assert.equal(body.paymentMethodId, 'pm_1');
      assert.deepEqual(body.amount, { value: '42.50', currency: 'USD' });
      assert.deepEqual(body.merchant, { name: 'Example Shop', url: 'https://shop.example.com', countryCode: 'US' });
      assert.equal(typeof body.expiresAt, 'string');
      assert.match(String(body.expiresAt), /^\d{4}-\d{2}-\d{2}T/);
      // The JWT names the user the card belongs to.
      const token = String(server.calls[0]!.headers.authorization).replace(/^Bearer /, '');
      const verified = await jwtVerify(token, createLocalJWKSet(crossmintJwks(SIGNING_PEM) as never), {
        issuer: 'proj_123',
        audience: 'crossmint.com',
      });
      assert.equal(verified.payload.sub, 'user_hash_abc');
    } finally {
      await server.close();
    }
  });

  it('asks for verification when the only card rail is pending, and refuses without a saved card', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({
          rails: [{ rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] }],
        }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      const prepared = await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.deepEqual(prepared, { transactionId: 'oi_1', nextAction: 'verification_required', rail: 'agentic-token' });

      const noCard = vaultFor(server.origin, { paymentMethod: null });
      await assert.rejects(
        () => noCard.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_required',
      );
      await assert.rejects(
        () => vault.prepare(purchase, moneyFromUnits(1000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'spend_cap',
      );
      await assert.rejects(
        () => vault.prepare({ ...purchase, userRefHash: undefined }, moneyFromUnits(5000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
      );
    } finally {
      await server.close();
    }
  });

  it('mints a card-network credential for the exact amount', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent());
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent());
        return;
      }
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        json(response, 200, {
          id: 'cred_1',
          rail: 'agentic-token',
          provider: 'vic',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: CARD },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      const card = await vault.placeholder('oi_1', moneyFromUnits(4250, 'USD'));
      assert.deepEqual(card, {
        number: '4242424242424242',
        expMonth: '12',
        expYear: '2030',
        cvc: '123',
        injectionRef: 'cred_1',
      });
      const mint = server.calls.find((call) => call.path === '/order-intents/oi_1/credentials');
      assert.deepEqual(mint?.body, {
        rail: 'agentic-token',
        provider: 'vic',
        amount: { value: '42.50', currency: 'USD' },
        credential: { format: 'card' },
      });
    } finally {
      await server.close();
    }
  });

  it('decrypts the encrypted-card fallback to the saved card', async () => {
    const jwe = await encryptedCard();
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({
          rails: [
            { rail: 'agentic-token', provider: 'vic', status: 'error', credentialFormats: ['card'], error: { code: 'CARD_RAIL_UNAVAILABLE' } },
            { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
          ],
        }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({
          rails: [{ rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] }],
        }));
        return;
      }
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        json(response, 200, {
          id: 'cred_2',
          rail: 'encrypted-card',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: jwe },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const prepared = await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.equal(prepared.nextAction, 'payment_ready');
      const card = await vault.placeholder('oi_1', moneyFromUnits(4250, 'USD'));
      assert.deepEqual(card, {
        number: '4242424242424242',
        expMonth: '12',
        expYear: '2030',
        cvc: '123',
        injectionRef: 'cred_2',
      });
      const mint = server.calls.find((call) => call.path === '/order-intents/oi_1/credentials');
      const body = mint?.body as { credential: { publicKey: { kty: string; n: string; e: string } } };
      assert.equal(body.credential.publicKey.kty, 'RSA');
      assert.equal(body.credential.publicKey.e, 'AQAB');
    } finally {
      await server.close();
    }
  });

  it('refuses the encrypted-card rail when no key pair is configured', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails: [{ rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] }] }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails: [{ rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] }] }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      await assert.rejects(
        () => vault.placeholder('oi_1', moneyFromUnits(4250, 'USD')),
        (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
      );
    } finally {
      await server.close();
    }
  });

  it('asks for verification when a network rail is pending even though the encrypted card is active', async () => {
    let railStatus = 'pending_verification';
    const server = await fixture((call, response) => {
      const rails = [
        { rail: 'agentic-token', provider: 'vic', status: railStatus, credentialFormats: ['card'] },
        { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
      ];
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'verification_required',
        rail: 'agentic-token',
      });
      await assert.rejects(
        () => vault.placeholder('oi_1', moneyFromUnits(4250, 'USD')),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_required' && error.details.next_action === 'verification_required',
      );
      railStatus = 'active';
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'payment_ready',
        rail: 'agentic-token',
      });
    } finally {
      await server.close();
    }
  });

  it('charges the encrypted card for an order the person approved with their passkey while a network rail waits', async () => {
    const jwe = await encryptedCard();
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        json(response, 200, {
          id: 'cred_3',
          rail: 'encrypted-card',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: jwe },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      // Without the approval the network rail still asks for its own passkey.
      const asking = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      assert.deepEqual(await asking.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'verification_required',
        rail: 'agentic-token',
      });
      const expected = { orderId: 'ord_1', termsHash: 'h'.repeat(43), userRefHash: 'user_hash_abc' };
      assert.equal(asking.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total), expected), true);
      assert.equal(
        asking.railReadyForApprovedOrder(intent({ rails }), consentFor(moneyFromUnits(4300, 'USD')), expected),
        false,
        'a consent for another total is not consent for this intent',
      );
      assert.equal(
        asking.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total, { orderId: 'ord_other' }), expected),
        false,
        'a consent for another order is not consent for this intent',
      );
      assert.equal(
        asking.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total, { termsHash: 'x'.repeat(43) }), expected),
        false,
        'a consent for earlier terms is not consent for this intent',
      );
      assert.equal(
        asking.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total, { userRefHash: 'user_hash_other' }), expected),
        false,
        'a consent for another person is not consent for this intent',
      );

      // With the order already approved by passkey, the saved card's encrypted
      // rail charges it: one approval, not two.
      const vault = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const prepared = await vault.prepare({ ...purchase, cardConsent: consentFor(purchase.total) }, moneyFromUnits(5000, 'USD'), 'order_2');
      assert.deepEqual(prepared, { transactionId: 'oi_1', nextAction: 'payment_ready', rail: 'encrypted-card' });
      const card = await vault.placeholder('oi_1', moneyFromUnits(4250, 'USD'));
      assert.deepEqual(card, {
        number: '4242424242424242',
        expMonth: '12',
        expYear: '2030',
        cvc: '123',
        injectionRef: 'cred_3',
      });
      const mint = server.calls.find((call) => call.path === '/order-intents/oi_1/credentials');
      assert.equal((mint?.body as { rail: string }).rail, 'encrypted-card');

      // A deployment with no decryption key does not send them to approve the
      // allowance again: the encrypted rail cannot carry the fill, and that is
      // the answer.
      const noKey = vaultFor(server.origin);
      assert.equal(noKey.railReadyForApprovedOrder(intent({ rails })), false);
      assert.deepEqual(await noKey.prepare({ ...purchase, cardConsent: consentFor(purchase.total) }, moneyFromUnits(5000, 'USD'), 'order_3'), {
        transactionId: 'oi_1',
        nextAction: 'encrypted_card_unavailable',
        reason: 'the encrypted-card key is not configured on this deployment, so the vault card cannot be filled',
        rail: 'encrypted-card',
      });
    } finally {
      await server.close();
    }
  });

  it('only skips the network’s own approval with a signed consent for the exact total', async () => {
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails }));
        return;
      }
      json(response, 404, {});
    });
    try {
      // A bare flag on the purchase is not a consent: it cannot be verified.
      const vault = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const forged = await vault.prepare({ ...purchase, passkeyApproved: true } as never, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.equal(forged.nextAction, 'verification_required', 'a bare boolean never skips verification');

      // A consent signed with another secret, for another total, or expired is no consent.
      const wrongSecret = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { secret: 'w'.repeat(40) }) },
        moneyFromUnits(5000, 'USD'),
        'order_2',
      );
      assert.equal(wrongSecret.nextAction, 'verification_required');
      const otherTotal = await vault.prepare(
        { ...purchase, cardConsent: consentFor(moneyFromUnits(4300, 'USD')) },
        moneyFromUnits(5000, 'USD'),
        'order_3',
      );
      assert.equal(otherTotal.nextAction, 'verification_required');
      const expired = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { now: Date.now() - 10 * 60_000 }) },
        moneyFromUnits(5000, 'USD'),
        'order_4',
      );
      assert.equal(expired.nextAction, 'verification_required');
      // A vault with no secret to verify with never trusts a token.
      const noSecret = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM, consentSecret: null });
      const unverifiable = await noSecret.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total) },
        moneyFromUnits(5000, 'USD'),
        'order_5',
      );
      assert.equal(unverifiable.nextAction, 'verification_required');

      // The genuine consent for this exact total lets the encrypted card charge.
      const genuine = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total) },
        moneyFromUnits(5000, 'USD'),
        'order_6',
      );
      assert.equal(genuine.nextAction, 'payment_ready');
    } finally {
      await server.close();
    }
  });

  it('binds a consent to its order, its terms and the person, and spends it once', async () => {
    const jwe = await encryptedCard();
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        json(response, 200, {
          id: 'cred_4',
          rail: 'encrypted-card',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: jwe },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const maxSpend = moneyFromUnits(5000, 'USD');
      // A consent is for one order, one set of terms and one person: a token
      // minted for anything else never lets the card rail skip verification.
      const otherOrder = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { orderId: 'ord_other' }) },
        maxSpend,
        'order_a',
      );
      assert.equal(otherOrder.nextAction, 'verification_required', 'another order’s consent covers nothing');
      const otherTerms = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { termsHash: 'x'.repeat(43) }) },
        maxSpend,
        'order_b',
      );
      assert.equal(otherTerms.nextAction, 'verification_required', 'a consent for earlier terms covers nothing');
      const otherPerson = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { userRefHash: 'user_hash_other' }) },
        maxSpend,
        'order_c',
      );
      assert.equal(otherPerson.nextAction, 'verification_required', 'another person’s consent covers nothing');

      // The genuine consent pays once; the same token presented again is spent.
      const consent = consentFor(purchase.total);
      const genuine = await vault.prepare({ ...purchase, cardConsent: consent }, maxSpend, 'order_d');
      assert.equal(genuine.nextAction, 'payment_ready');
      const replayed = await vault.prepare({ ...purchase, cardConsent: consent }, maxSpend, 'order_e');
      assert.equal(replayed.nextAction, 'verification_required', 'a spent consent cannot skip verification a second time');
    } finally {
      await server.close();
    }
  });

  it('spends a consent on every path that accepts it, not only the prepare that uses the fallback', async () => {
    const jwe = await encryptedCard();
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && (call.path === '/order-intents/oi_1' || call.path === '/order-intents/oi_2')) {
        json(response, 200, intent({ orderIntentId: call.path.endsWith('oi_2') ? 'oi_2' : 'oi_1', rails }));
        return;
      }
      if (call.method === 'POST' && call.path.endsWith('/credentials')) {
        json(response, 200, {
          id: 'cred_6',
          rail: 'encrypted-card',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: jwe },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      const expected = { orderId: 'ord_1', termsHash: 'h'.repeat(43), userRefHash: 'user_hash_abc' };
      const maxSpend = moneyFromUnits(5000, 'USD');

      // Adopting an intent under a consent spends it on that intent: the same
      // token cannot approve a second allowance, while the grant it made stands.
      const adopting = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const adopted = consentFor(purchase.total);
      adopting.adoptIntent({ userRefHash: 'user_hash_abc', orderIntentId: 'oi_1', expected: purchase.total, ...expected, cardConsent: adopted, idempotencyKey: 'order_1' });
      // The same token for the same intent again is the same grant, not a new one.
      adopting.adoptIntent({ userRefHash: 'user_hash_abc', orderIntentId: 'oi_1', expected: purchase.total, ...expected, cardConsent: adopted, idempotencyKey: 'order_1' });
      assert.equal((await adopting.placeholder('oi_1', purchase.total)).number, '4242424242424242');
      const replayed = await adopting.prepare({ ...purchase, cardConsent: adopted }, maxSpend, 'order_2');
      assert.equal(replayed.nextAction, 'verification_required', 'a consent spent on one intent does not approve another allowance');
      // The same token cannot arm a different intent either.
      adopting.adoptIntent({ userRefHash: 'user_hash_abc', orderIntentId: 'oi_2', expected: purchase.total, ...expected, cardConsent: adopted, idempotencyKey: 'order_3' });
      await assert.rejects(
        () => adopting.placeholder('oi_2', purchase.total),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_required',
        'a spent consent arms no other intent',
      );

      // Accepting a consent in the readiness check spends it too.
      const asking = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM });
      const ready = consentFor(purchase.total);
      assert.equal(asking.railReadyForApprovedOrder(intent({ rails }), ready, expected), true);
      const afterReady = await asking.prepare({ ...purchase, cardConsent: ready }, maxSpend, 'order_4');
      assert.equal(afterReady.nextAction, 'verification_required', 'a consent spent by the readiness check approves no allowance');
    } finally {
      await server.close();
    }
  });

  it('lets a passkey fallback lapse when the consent that granted it expires', async () => {
    const jwe = await encryptedCard();
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails }));
        return;
      }
      if (call.method === 'POST' && call.path === '/order-intents/oi_1/credentials') {
        json(response, 200, {
          id: 'cred_5',
          rail: 'encrypted-card',
          amount: { value: '42.50', currency: 'USD' },
          credential: { format: 'card', value: jwe },
        });
        return;
      }
      json(response, 404, {});
    });
    try {
      let clock = Date.now();
      const vault = vaultFor(server.origin, { privateKey: ENCRYPTION_PEM, now: () => clock });
      const prepared = await vault.prepare(
        { ...purchase, cardConsent: consentFor(purchase.total, { now: clock }) },
        moneyFromUnits(5000, 'USD'),
        'order_1',
      );
      assert.equal(prepared.nextAction, 'payment_ready');
      const card = await vault.placeholder('oi_1', purchase.total);
      assert.equal(card.number, '4242424242424242');

      // Once the consent that granted the fallback has expired, the network
      // rail asks for the person's own passkey again.
      clock += 6 * 60_000;
      await assert.rejects(
        () => vault.placeholder('oi_1', purchase.total),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_required' && error.details.next_action === 'verification_required',
      );
      const expected = { orderId: 'ord_1', termsHash: 'h'.repeat(43), userRefHash: 'user_hash_abc' };
      assert.equal(vault.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total, { now: clock }), expected), true);
      assert.equal(
        vault.railReadyForApprovedOrder(intent({ rails }), consentFor(purchase.total, { now: clock - 6 * 60_000 }), expected),
        false,
        'an expired consent does not approve the order again',
      );
    } finally {
      await server.close();
    }
  });

  it('never mints a second allowance when the remembered one could not be read', async () => {
    let failRead = false;
    let created = 0;
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        created += 1;
        json(response, 200, intent());
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        if (failRead) json(response, 500, {});
        else json(response, 200, intent());
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      const first = await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.equal(first.transactionId, 'oi_1');
      failRead = true;
      await assert.rejects(
        () => vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'store_unavailable' && error.details.order_intent_id === 'oi_1',
      );
      assert.equal(created, 1, 'an unreadable allowance is never replaced with a second one');
    } finally {
      await server.close();
    }
  });

  it('treats a hosted checkout’s order intent as payable through the encrypted-card rail without a key', async () => {
    const rails = [
      { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
      { rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] },
    ];
    let created = 0;
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        created += 1;
        json(response, 200, intent({ orderIntentId: `oi_${created}`, rails }));
        return;
      }
      if (call.method === 'GET' && call.path.startsWith('/order-intents/oi_')) {
        json(response, 200, intent({ orderIntentId: call.path.split('/').pop() ?? 'oi_1', rails }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      // A hosted checkout still needs a current signed consent. Missing, stale,
      // or already spent on another allowance is not payable, even though
      // Crossmint holds the encrypted-card rail and no key of ours is required.
      const missing = await vault.prepare({ ...purchase, checkout: true }, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.equal(missing.nextAction, 'verification_required');
      const stale = await vault.prepare(
        { ...purchase, checkout: true, cardConsent: consentFor(purchase.total, { now: Date.now() - 10 * 60_000 }) },
        moneyFromUnits(5000, 'USD'),
        'order_stale',
      );
      assert.equal(stale.nextAction, 'verification_required');
      const consent = consentFor(purchase.total);
      const checkout = await vault.prepare(
        { ...purchase, checkout: true, cardConsent: consent },
        moneyFromUnits(5000, 'USD'),
        'order_ok',
      );
      assert.match(checkout.transactionId, /^oi_/);
      assert.equal(checkout.nextAction, 'payment_ready');
      const spent = await vault.prepare(
        { ...purchase, checkout: true, cardConsent: consent },
        moneyFromUnits(5000, 'USD'),
        'order_other',
      );
      assert.equal(spent.nextAction, 'verification_required', 'a spent consent does not approve another allowance');
      // Filling the card into a store's own page still needs the key (or the
      // network's own verification).
      const fill = await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_2');
      assert.equal(fill.nextAction, 'verification_required');
    } finally {
      await server.close();
    }
  });

  it('never replaces a card allowance that already has a charge or a payment in flight', async () => {
    let current = intent();
    let created = 0;
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        created += 1;
        json(response, 200, intent({ orderIntentId: `oi_${created}` }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, current);
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      assert.equal((await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1')).transactionId, 'oi_1');
      // The allowance was charged: a second prepare must not mint another one.
      current = intent({ amount: { total: '42.50', spent: '42.50', reserved: '0.00', available: '0.00', currency: 'USD' } });
      await assert.rejects(
        () => vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict' && error.details.order_intent_id === 'oi_1',
      );
      // Money held on it is a payment in flight: no second allowance either.
      current = intent({ amount: { total: '42.50', spent: '0.00', reserved: '42.50', available: '0.00', currency: 'USD' } });
      await assert.rejects(
        () => vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict' && error.details.order_intent_id === 'oi_1',
      );
      assert.equal(created, 1, 'no second allowance was minted for the order');
    } finally {
      await server.close();
    }
  });

  it('registers a saved card for Order Intents as its owner and maps a refusal', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'PUT' && call.path === '/api/2026-09-16/payment-methods/pm_1/order-intent-registration') {
        json(response, 200, { ok: true });
        return;
      }
      if (call.method === 'PUT' && call.path === '/api/2026-09-16/payment-methods/pm_other/order-intent-registration') {
        json(response, 404, { error: true, code: 'not_found', message: 'No such payment method' });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintOrderIntentsClient({ clientKey: 'ck_1', origin: 'https://bailey.example', baseUrl: `${server.origin}/api/unstable` });
      await client.registerPaymentMethod('jwt_owner', 'pm_1', { email: 'ada@example.com', countryCode: 'ng', languageCode: 'en-GB' });
      const call = server.calls[0]!;
      assert.equal(call.headers['x-api-key'], 'ck_1');
      assert.equal(call.headers.authorization, 'Bearer jwt_owner');
      assert.equal(call.headers.origin, 'https://bailey.example');
      assert.deepEqual(call.body, { email: 'ada@example.com', countryCode: 'NG', languageCode: 'en-GB' });
      await assert.rejects(
        () => client.registerPaymentMethod('jwt_owner', 'pm_other', { email: 'ada@example.com', countryCode: 'NG' }),
        (error: unknown) => error instanceof CommerceError && error.code === 'not_found' && /No such payment method/.test(error.message),
      );
      await assert.rejects(
        () => client.registerPaymentMethod('jwt_owner', 'pm_1', { email: 'not-an-email', countryCode: 'NG' }),
        (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
      );
    } finally {
      await server.close();
    }
  });

  it('lists the saved cards with what they call themselves, and deletes one as its owner', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'GET' && call.path === '/api/2026-09-16/payment-methods') {
        json(response, 200, {
          data: [
            { paymentMethodId: 'pm_1', type: 'card', status: 'active', card: { brand: 'visa', last4: '4242', expiration: { month: '12', year: '2028' } } },
            { paymentMethodId: 'pm_2', type: 'bank-account-us', status: 'active' },
            { paymentMethodId: 'pm_3', type: 'card', status: 'deleted', card: { brand: 'visa', last4: '0000', expiration: { month: '01', year: '2030' } } },
          ],
        });
        return;
      }
      if (call.method === 'DELETE' && call.path === '/api/2026-09-16/payment-methods/pm_1') {
        json(response, 200, { ok: true });
        return;
      }
      if (call.method === 'DELETE' && call.path === '/api/2026-09-16/payment-methods/pm_gone') {
        json(response, 404, { code: 'not_found', message: 'No such payment method' });
        return;
      }
      if (call.method === 'DELETE' && call.path === '/api/2026-09-16/payment-methods/pm_denied') {
        json(response, 403, { code: 'forbidden', message: 'Missing payment-methods.delete scope' });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintOrderIntentsClient({ clientKey: 'ck_1', origin: 'https://bailey.example', baseUrl: `${server.origin}/api/unstable` });
      const cards = await client.listPaymentMethods('jwt_owner');
      assert.deepEqual(cards, [{ paymentMethodId: 'pm_1', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2028 }]);
      const listed = server.calls[0]!;
      assert.equal(listed.headers['x-api-key'], 'ck_1');
      assert.equal(listed.headers.authorization, 'Bearer jwt_owner');
      assert.equal(listed.headers.origin, 'https://bailey.example');

      await client.deletePaymentMethod('jwt_owner', 'pm_1');
      const removed = server.calls[1]!;
      assert.equal(removed.method, 'DELETE');
      assert.equal(removed.headers['x-api-key'], 'ck_1');
      assert.equal(removed.headers.authorization, 'Bearer jwt_owner');
      // A card already gone counts as deleted; any other refusal is an error.
      await client.deletePaymentMethod('jwt_owner', 'pm_gone');
      await assert.rejects(
        () => client.deletePaymentMethod('jwt_owner', 'pm_denied'),
        (error: unknown) => error instanceof CommerceError && error.code === 'forbidden',
      );
    } finally {
      await server.close();
    }
  });

  it('resumes the same order intent when the same purchase is prepared again', async () => {
    let railStatus = 'pending_verification';
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent({ rails: [{ rail: 'agentic-token', provider: 'vic', status: railStatus, credentialFormats: ['card'] }] }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails: [{ rail: 'agentic-token', provider: 'vic', status: railStatus, credentialFormats: ['card'] }] }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'verification_required',
        rail: 'agentic-token',
      });
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'verification_required',
        rail: 'agentic-token',
      });
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/order-intents').length, 1);
      railStatus = 'active';
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'payment_ready',
        rail: 'agentic-token',
      });
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/order-intents').length, 1);
    } finally {
      await server.close();
    }
  });

  it('re-adopts an intent an earlier process minted instead of minting a second one', async () => {
    let created = 0;
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        created += 1;
        json(response, 200, intent({ orderIntentId: 'oi_new' }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent({ rails: [{ rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] }] }));
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      vault.adoptIntent({
        userRefHash: 'user_hash_abc',
        orderIntentId: 'oi_1',
        expected: purchase.total,
        idempotencyKey: 'order_1',
      });
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'verification_required',
        rail: 'agentic-token',
      });
      assert.equal(created, 0, 'the adopted intent was reused, not minted again');
      // The adopted intent still knows its owner and total for a status read.
      assert.equal(await vault.status('oi_1'), 'pending');
    } finally {
      await server.close();
    }
  });

  it('mints a fresh intent when the remembered one was for a different amount', async () => {
    let created = 0;
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        const body = call.body as { amount: { value: string } };
        created += 1;
        const id = `oi_${created}`;
        json(response, 200, intent({ orderIntentId: id, amount: { total: body.amount.value, spent: '0.00', reserved: '0.00', available: body.amount.value, currency: 'USD' } }));
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, intent());
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'payment_ready',
        rail: 'agentic-token',
      });
      // The same purchase re-reads the same intent: no second create call.
      assert.deepEqual(await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1'), {
        transactionId: 'oi_1',
        nextAction: 'payment_ready',
        rail: 'agentic-token',
      });
      // A repriced purchase refuses to reuse it and mints a new allowance.
      assert.deepEqual(
        await vault.prepare({ ...purchase, total: moneyFromUnits(6000, 'USD') }, moneyFromUnits(7000, 'USD'), 'order_1'),
        { transactionId: 'oi_2', nextAction: 'payment_ready', rail: 'agentic-token' },
      );
      const creates = server.calls.filter((call) => call.method === 'POST' && call.path === '/order-intents');
      assert.equal(creates.length, 2);
      assert.equal((creates[1]!.body as { amount: { value: string } }).amount.value, '60.00');
    } finally {
      await server.close();
    }
  });

  it('refuses to mint for an order intent it did not create', async () => {
    const server = await fixture((_call, response) => json(response, 404, {}));
    try {
      const vault = vaultFor(server.origin);
      await assert.rejects(
        () => vault.placeholder('oi_unknown', moneyFromUnits(4250, 'USD')),
        (error: unknown) => error instanceof CommerceError && error.code === 'not_found',
      );
      assert.equal(await vault.status('oi_unknown'), 'unknown');
    } finally {
      await server.close();
    }
  });

  it('reads paid, pending and failed from the order intent amount and status', async () => {
    let current = intent({ amount: { total: '42.50', spent: '0.00', reserved: '42.50', available: '0.00', currency: 'USD' } });
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/order-intents') {
        json(response, 200, intent());
        return;
      }
      if (call.method === 'GET' && call.path === '/order-intents/oi_1') {
        json(response, 200, current);
        return;
      }
      json(response, 404, {});
    });
    try {
      const vault = vaultFor(server.origin);
      await vault.prepare(purchase, moneyFromUnits(5000, 'USD'), 'order_1');
      assert.equal(await vault.status('oi_1'), 'pending');
      current = intent({ amount: { total: '42.50', spent: '10.00', reserved: '0.00', available: '32.50', currency: 'USD' } });
      assert.equal(await vault.status('oi_1'), 'pending', 'a partial charge is not this order paid');
      current = intent({ amount: { total: '42.50', spent: '42.50', reserved: '0.00', available: '0.00', currency: 'NGN' } });
      assert.equal(await vault.status('oi_1'), 'pending', 'a charge in another currency is not this order paid');
      current = intent({ amount: { total: '42.50', spent: '42.50', reserved: '0.00', available: '0.00', currency: 'USD' } });
      assert.equal(await vault.status('oi_1'), 'paid');
      current = intent({ status: 'expired', amount: { total: '42.50', spent: '0.00', reserved: '0.00', available: '42.50', currency: 'USD' } });
      assert.equal(await vault.status('oi_1'), 'failed');
    } finally {
      await server.close();
    }
  });

  it('decrypts a card encrypted to the public key and rejects a wrong key', async () => {
    const jwe = await encryptedCard();
    assert.deepEqual(await decryptCrossmintCard(jwe, ENCRYPTION_PEM), CARD);
    const other = rsa().privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await assert.rejects(
      () => decryptCrossmintCard(jwe, other),
      (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
    );
  });
});

describe('vaultFromEnv for Crossmint', () => {
  const base = {
    COMMERCE_CARD_VAULT: 'crossmint',
    CROSSMINT_CLIENT_API_KEY: 'ck_1',
    CROSSMINT_PROJECT_ID: 'proj_123',
    CROSSMINT_JWT_PRIVATE_KEY: SIGNING_PEM,
  };

  it('is off until the client key, the project and the signing key are all set', () => {
    assert.equal(vaultFromEnv({}).id, 'none');
    assert.equal(vaultFromEnv({ COMMERCE_CARD_VAULT: 'crossmint' }).id, 'none');
    assert.equal(vaultFromEnv({ ...base, CROSSMINT_CLIENT_API_KEY: '' }).id, 'none');
    assert.equal(vaultFromEnv({ ...base, CROSSMINT_PROJECT_ID: '' }).id, 'none');
    assert.equal(vaultFromEnv({ ...base, CROSSMINT_JWT_PRIVATE_KEY: '' }).id, 'none');
    const vault = vaultFromEnv(base);
    assert.equal(vault.id, 'crossmint');
    assert.ok(vault instanceof CrossmintVault);
    assert.equal(vault.clientKey, 'ck_1');
    assert.equal(vaultFromEnv({ ...base, COMMERCE_CARD_VAULT: 'none' }) instanceof DisabledVault, true);
  });
});
