import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizationKey, authContext } from './authorization.mjs';

const der = 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgP1x7n1n4cQ0Q0mT8s0mY3y9t4l2m0m4q1t3c8b6m2mGhRANCAAQ';

test('a base64 key is handed over untouched', () => {
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: der }), der);
  assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: der }), {
    authorization_context: { authorization_private_keys: [der] },
  });
});

test('a PEM is converted to the body Privy reads', () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.slice(0, 32)}\n${der.slice(32)}\n-----END PRIVATE KEY-----\n`;
  assert.equal(authorizationKey({ PRIVY_AUTHORIZATION_PRIVATE_KEY: pem }), der);
});

test('no key means no authorization context', () => {
  assert.equal(authorizationKey({}), null);
  assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: '   ' }), {});
  assert.deepEqual(authContext({ PRIVY_AUTHORIZATION_PRIVATE_KEY: 'short' }), {});
});
