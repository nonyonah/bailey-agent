import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizationKey, authContext, signerFailure } from './authorization.mjs';

// A real P-256 PKCS#8 key, shortened to what the shape check reads. The DER prefix
// and the curve OID are the parts that decide whether Privy can use a value.
const p256 = Buffer.concat([
  Buffer.from([0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]),
  Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b]),
  Buffer.alloc(120, 0x11),
]);
const der = p256.toString('base64');

test('a base64 key is handed to Privy untouched', () => {
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: der }), der);
  assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: der }), {
    authorization_context: { authorization_private_keys: [der] },
  });
});

test('a PEM becomes the body Privy reads, quoted or not', () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.slice(0, 32)}\n${der.slice(32)}\n-----END PRIVATE KEY-----\n`;
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: pem }), der);
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: JSON.stringify(pem) }), der);
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: `"${der}"` }), der);
});

test('a value Privy could not use is treated as absent, so it cannot break a rail', () => {
  // What a dashboard hands back when a paste is mangled: quotes, a cut tail, junk.
  for (const broken of ['MIGgarbagegarbagegarbagegarbagegarbage', der.slice(0, 40), 'not-a-key-at-all-but-long-enough-to-try']) {
    assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: broken }), null, broken);
    assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: broken }), {});
  }
  assert.equal(authorizationKey({}), null);
  assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: '   ' }), {});
});

test('a failure is described without quoting the request Privy refused', () => {
  assert.equal(signerFailure({ status: 400, code: 'invalid_request' }), 'Privy refused the request (400 invalid_request): the request shape was not one Privy accepts');
  assert.equal(signerFailure({ status: 401 }), 'Privy refused the request (401)');
  assert.equal(signerFailure(new TypeError('fetch failed')), 'Privy could not be reached');
  assert.equal(signerFailure({ message: 'secret-bearing detail' }), 'The signer could not complete the request');

  // The SDK puts the code, and the refused body, inside the error. The code is worth
  // reading; the body is not, and never travels.
  const embedded = {
    status: 400,
    error: '400 {"error":"broadcast failed","code":"transaction_broadcast_failure","data":{"transaction":"' + 'Q'.repeat(300) + '"}}',
  };
  const described = signerFailure(embedded);
  assert.match(described, /400 transaction_broadcast_failure/);
  assert.match(described, /no gas/);
  assert.doesNotMatch(described, /QQQQ/);
});
