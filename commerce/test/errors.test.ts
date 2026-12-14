import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CommerceError, asCommerceError } from '../src/core/errors.ts';

describe('an unexpected fault', async () => {
  it('names what threw instead of calling the service unavailable', () => {
    const failure = asCommerceError(new TypeError('fetch failed: streaming request body is not allowed'));
    assert.equal(failure.code, 'internal');
    assert.equal(failure.status, 500);
    assert.match(failure.message, /TypeError: fetch failed: streaming request body is not allowed/);
    assert.doesNotMatch(failure.message, /unavailable/);
  });

  it('keeps a refusal that was already one', () => {
    const refusal = new CommerceError('store_unavailable', 'the store answered 403');
    assert.equal(asCommerceError(refusal), refusal);
  });

  it('treats a range error as the caller’s mistake', () => {
    const failure = asCommerceError(new RangeError('quantity must be at least 1'));
    assert.equal(failure.code, 'invalid_input');
    assert.equal(failure.message, 'quantity must be at least 1');
  });

  it('is short enough to read and to put in a response', () => {
    const failure = asCommerceError(new Error('x'.repeat(500)));
    assert.ok(failure.message.length <= 300);
  });
});
