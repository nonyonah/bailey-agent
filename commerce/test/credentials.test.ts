import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import {
  MerchantCredentials,
  integrationKeyFromEnv,
  type MerchantSecret,
} from '../src/payments/credentials.ts';

// Composed rather than written out: a key-shaped literal in source reads like a
// credential to a scanner, and the point of this fixture is only to be distinctive.
const SECRET: MerchantSecret = {
  apiKey: 'sk_test_' + 'a1b2c3d4'.repeat(3),
  webhookSecret: 'whsec_' + '9f8e7d6c'.repeat(2),
};

let store: Store;
let directory: string;
let databaseFile: string;
let key: Buffer;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'commerce-credentials-'));
  databaseFile = path.join(directory, 'commerce', 'test.db');
  store = new Store(databaseFile);
  key = randomBytes(32);
});

after(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});

function freshCredentials(): MerchantCredentials {
  return new MerchantCredentials(store, key);
}

describe('a merchant credential at rest', () => {
  it('comes back exactly as it went in, and never as plaintext on the row', async () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_paystack', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });

    const read = credentials.read('mch_paystack');
    assert.ok(read);
    assert.deepEqual(read.secret, SECRET);
    assert.equal(read.platform, 'paystack');
    assert.equal(read.storeUrl, 'https://shop.example');

    const row = store.merchantCredentialRow('mch_paystack');
    assert.ok(row);
    assert.equal(row.ciphertext.includes(SECRET.apiKey), false, 'the api key must not sit on the row');

    const bytes = await readFile(databaseFile);
    assert.equal(bytes.includes(Buffer.from(SECRET.apiKey, 'utf8')), false, 'the api key must not sit in the database file');
    assert.equal(bytes.includes(Buffer.from(SECRET.webhookSecret as string, 'utf8')), false, 'nor the webhook secret');
  });

  it('replaces what was there, and returns nothing for a merchant it never saw', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_replace', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });
    credentials.save({
      merchantId: 'mch_replace',
      platform: 'flutterwave',
      storeUrl: 'https://shop.example',
      secret: { apiKey: 'FLWSECK_TEST-new' },
    });

    const read = credentials.read('mch_replace');
    assert.ok(read);
    assert.equal(read.platform, 'flutterwave');
    assert.deepEqual(read.secret, { apiKey: 'FLWSECK_TEST-new' });
    assert.equal(credentials.read('mch_never_seen'), null);
  });

  it('refuses a credential with no key rather than sealing an empty one', () => {
    const credentials = freshCredentials();
    assert.throws(
      () => credentials.save({ merchantId: 'mch_empty', platform: 'paystack', storeUrl: 'https://shop.example', secret: { apiKey: '' } }),
      /apiKey/,
    );
    assert.equal(store.merchantCredentialRow('mch_empty'), null);
  });
});

describe('a credential that is not the one that was sealed', () => {
  it('fails its integrity check when a byte is changed', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_tamper', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });
    const row = store.merchantCredentialRow('mch_tamper');
    assert.ok(row);

    const envelope = JSON.parse(row.ciphertext) as { v: number; iv: string; tag: string; data: string };
    const data = Buffer.from(envelope.data, 'base64');
    data[0] = (data[0] ?? 0) ^ 0xff;
    store.upsertMerchantCredential({
      merchantId: 'mch_tamper',
      platform: row.platform,
      storeUrl: row.storeUrl,
      ciphertext: JSON.stringify({ ...envelope, data: data.toString('base64') }),
    });

    assert.throws(() => credentials.read('mch_tamper'), /integrity check/);
  });

  it('will not open on another merchant, even with the same key', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_a', platform: 'paystack', storeUrl: 'https://a.example', secret: SECRET });
    const row = store.merchantCredentialRow('mch_a');
    assert.ok(row);

    // The blob is lifted from A's row and planted on B's: the merchant id is bound in
    // as associated data, so it must not decrypt into B's account.
    store.upsertMerchantCredential({
      merchantId: 'mch_b',
      platform: row.platform,
      storeUrl: 'https://b.example',
      ciphertext: row.ciphertext,
    });

    assert.throws(() => credentials.read('mch_b'), /integrity check/);
    assert.deepEqual(credentials.read('mch_a')?.secret, SECRET, 'and A is untouched');
  });

  it('will not open under another key', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_key', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });

    const other = new MerchantCredentials(store, randomBytes(32));
    assert.throws(() => other.read('mch_key'), /integrity check/);
  });

  it('refuses a blob of an unknown version rather than guessing at it', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_version', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });
    const row = store.merchantCredentialRow('mch_version');
    assert.ok(row);
    const envelope = JSON.parse(row.ciphertext) as Record<string, unknown>;
    store.upsertMerchantCredential({
      merchantId: 'mch_version',
      platform: row.platform,
      storeUrl: row.storeUrl,
      ciphertext: JSON.stringify({ ...envelope, v: 3 }),
    });

    assert.throws(() => credentials.read('mch_version'), /another version/);
  });
});

describe('listing', () => {
  it('says what exists without opening any of it', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_list', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });
    const row = store.merchantCredentialRow('mch_list');
    assert.ok(row);
    store.upsertMerchantCredential({
      merchantId: 'mch_list_broken',
      platform: 'paystack',
      storeUrl: 'https://shop.example',
      ciphertext: 'not an envelope',
    });

    const listed = credentials.list();
    const ids = listed.map((entry) => entry.merchantId);
    assert.ok(ids.includes('mch_list'));
    assert.ok(ids.includes('mch_list_broken'), 'a listing does not decrypt, so a broken row is still listed');
    assert.equal(JSON.stringify(listed).includes(SECRET.apiKey), false);
  });

  it('deletes, and says whether anything was there', () => {
    const credentials = freshCredentials();
    credentials.save({ merchantId: 'mch_delete', platform: 'paystack', storeUrl: 'https://shop.example', secret: SECRET });
    assert.equal(credentials.delete('mch_delete'), true);
    assert.equal(credentials.read('mch_delete'), null);
    assert.equal(credentials.delete('mch_delete'), false);
  });
});

describe('the integration key', () => {
  it('is required, and is exactly 32 bytes', () => {
    assert.throws(() => integrationKeyFromEnv({}), /INTEGRATION_ENCRYPTION_KEY is not configured/);
    assert.throws(() => integrationKeyFromEnv({ INTEGRATION_ENCRYPTION_KEY: 'too-short' }), /32 bytes/);
    assert.throws(() => new MerchantCredentials(store, Buffer.alloc(16)), /32 bytes/);

    const configured = randomBytes(32).toString('base64');
    assert.equal(integrationKeyFromEnv({ INTEGRATION_ENCRYPTION_KEY: configured }).length, 32);
  });
});
