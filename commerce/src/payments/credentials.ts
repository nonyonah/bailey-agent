/**
 * A merchant's own rail credentials, sealed before they reach the store.
 *
 * The store keeps bytes it cannot read: everything here is AES-256-GCM under
 * INTEGRATION_ENCRYPTION_KEY, with the merchant id bound in as associated data, so a
 * ciphertext lifted from one merchant's row and planted on another's fails to open
 * instead of decrypting into the wrong account.
 *
 * The key is the operator's, from the environment, and there is no default: without
 * it a credential is refused, never stored in the clear as a fallback.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { CommerceError } from '../core/errors.ts';
import type { Store } from '../core/store.ts';

/** What a merchant's rail account amounts to: its key, and a webhook secret if the rail has one. */
export interface MerchantSecret {
  readonly apiKey: string;
  readonly webhookSecret?: string;
}

/** On the row. `v` so a future envelope can be told apart rather than guessed at. */
interface SealedCredential {
  readonly v: 2;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

export interface StoredMerchantCredential {
  readonly merchantId: string;
  readonly platform: string;
  readonly storeUrl: string;
  readonly secret: MerchantSecret;
  readonly updatedAt: number;
}

export interface MerchantCredentialRow {
  readonly merchantId: string;
  readonly platform: string;
  readonly storeUrl: string;
  readonly updatedAt: number;
}

const VERSION = 2;
/** The merchant id is bound in, so a sealed blob is only ever good for the row it was written for. */
const aad = (merchantId: string) => Buffer.from(`merchant_credentials:v${VERSION}:${merchantId}`, 'utf8');

function seal(key: Buffer, merchantId: string, secret: MerchantSecret): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(merchantId));
  const plaintext = Buffer.from(JSON.stringify(secret), 'utf8');
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope: SealedCredential = {
    v: VERSION,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(envelope);
}

function open(key: Buffer, merchantId: string, ciphertext: string): MerchantSecret {
  let envelope: SealedCredential;
  try {
    envelope = JSON.parse(ciphertext) as SealedCredential;
  } catch {
    throw new CommerceError('internal', 'a merchant credential is unreadable');
  }
  if (envelope.v !== VERSION) {
    throw new CommerceError('internal', 'a merchant credential was sealed by another version');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAAD(aad(merchantId));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  let secret: MerchantSecret;
  try {
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
    secret = JSON.parse(plaintext.toString('utf8')) as MerchantSecret;
  } catch {
    // A tampered blob, a wrong key, and a blob moved from another merchant all land
    // here, and all mean the same thing: this credential is not one we may use.
    throw new CommerceError('internal', 'a merchant credential failed its integrity check');
  }
  if (typeof secret?.apiKey !== 'string' || secret.apiKey.length === 0) {
    throw new CommerceError('internal', 'a merchant credential opened without an apiKey');
  }
  return secret;
}

/** Key material for merchant credentials. Fixed length, no default: refuse to run without it. */
export function integrationKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.INTEGRATION_ENCRYPTION_KEY;
  if (!raw) throw new Error('INTEGRATION_ENCRYPTION_KEY is not configured');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('INTEGRATION_ENCRYPTION_KEY must decode to 32 bytes');
  return key;
}

export class MerchantCredentials {
  readonly #store: Store;
  readonly #key: Buffer;

  constructor(store: Store, key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('integration key must be 32 bytes');
    this.#store = store;
    this.#key = key;
  }

  /** Seals the secret and keeps only the bytes. The plaintext never reaches the store. */
  save(
    spec: { merchantId: string; platform: string; storeUrl: string; secret: MerchantSecret },
    now = Date.now(),
  ): void {
    if (typeof spec.merchantId !== 'string' || spec.merchantId.length === 0) {
      throw new CommerceError('invalid_input', 'a merchant credential needs a merchant id');
    }
    if (typeof spec.secret?.apiKey !== 'string' || spec.secret.apiKey.length === 0) {
      throw new CommerceError('invalid_input', 'a merchant credential needs an apiKey');
    }
    if (typeof spec.platform !== 'string' || spec.platform.length === 0) {
      throw new CommerceError('invalid_input', 'a merchant credential needs a platform');
    }
    this.#store.upsertMerchantCredential(
      {
        merchantId: spec.merchantId,
        platform: spec.platform,
        storeUrl: spec.storeUrl,
        ciphertext: seal(this.#key, spec.merchantId, spec.secret),
      },
      now,
    );
  }

  /** The secret in the clear, for the one caller that is about to spend it. */
  read(merchantId: string): StoredMerchantCredential | null {
    const row = this.#store.merchantCredentialRow(merchantId);
    if (!row) return null;
    return {
      merchantId: row.merchantId,
      platform: row.platform,
      storeUrl: row.storeUrl,
      secret: open(this.#key, row.merchantId, row.ciphertext),
      updatedAt: row.updatedAt,
    };
  }

  /** What exists, without opening anything: a listing never decrypts. */
  list(): MerchantCredentialRow[] {
    return this.#store.merchantCredentialRows();
  }

  delete(merchantId: string): boolean {
    return this.#store.deleteMerchantCredential(merchantId);
  }
}
