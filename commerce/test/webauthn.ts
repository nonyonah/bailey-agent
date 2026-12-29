/**
 * A software passkey for the tests: it makes the registration and assertion
 * responses a real authenticator would, so the whole ceremony runs through
 * @simplewebauthn/server instead of a stub.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  if (value < 65536) {
    const bytes = Buffer.alloc(3);
    bytes[0] = (major << 5) | 25;
    bytes.writeUInt16BE(value, 1);
    return bytes;
  }
  const bytes = Buffer.alloc(5);
  bytes[0] = (major << 5) | 26;
  bytes.writeUInt32BE(value, 1);
  return bytes;
}

function cbor(value: unknown): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) {
    const parts: Buffer[] = [];
    for (const [key, entry] of value) parts.push(cbor(key), cbor(entry));
    return Buffer.concat([cborHead(5, value.size), ...parts]);
  }
  throw new Error('unsupported CBOR value');
}

export interface TestPasskey {
  readonly credentialId: string;
  readonly privateKey: KeyObject;
}

/** A registration response for the options the server handed out. */
export function registerPasskey(input: { challenge: string; origin: string; rpID: string; credentialId?: string }): {
  passkey: TestPasskey;
  response: Record<string, unknown>;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error('the test key has no coordinates');
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const credentialId = input.credentialId ?? randomBytes(16).toString('base64url');
  const rawId = Buffer.from(credentialId, 'base64url');
  // ES256 public key in COSE: kty EC2 (2), alg ES256 (-7), crv P-256 (1), x, y.
  const coseKey = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ]);
  const rpIdHash = createHash('sha256').update(input.rpID).digest();
  const flags = Buffer.from([0x45]); // user present, user verified, attested credential data
  const counter = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16);
  const idLength = Buffer.alloc(2);
  idLength.writeUInt16BE(rawId.length, 0);
  const authData = Buffer.concat([rpIdHash, flags, counter, aaguid, idLength, rawId, cbor(coseKey)]);
  const attestationObject = cbor(new Map<string, unknown>([
    ['fmt', 'none'],
    ['attStmt', new Map<string, unknown>()],
    ['authData', authData],
  ]));
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: 'webauthn.create',
    challenge: input.challenge,
    origin: input.origin,
    crossOrigin: false,
  }));
  return {
    passkey: { credentialId, privateKey },
    response: {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    },
  };
}

/** An assertion signed by the passkey, for the authentication options handed out. */
export function signInWithPasskey(input: {
  challenge: string;
  origin: string;
  rpID: string;
  passkey: TestPasskey;
  counter?: number;
}): Record<string, unknown> {
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: 'webauthn.get',
    challenge: input.challenge,
    origin: input.origin,
    crossOrigin: false,
  }));
  const rpIdHash = createHash('sha256').update(input.rpID).digest();
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(input.counter ?? 1, 0);
  const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counter]);
  const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), input.passkey.privateKey);
  return {
    id: input.passkey.credentialId,
    rawId: input.passkey.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: signature.toString('base64url'),
      userHandle: null,
    },
    clientExtensionResults: {},
  };
}
