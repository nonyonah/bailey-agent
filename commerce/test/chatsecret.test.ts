import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoChatSecret, chatSecretKeys } from '../src/core/chatsecret.ts';

describe('chat secrets', () => {
  it('names a password, a code, and a card, and ignores a normal field', () => {
    assert.deepEqual(
      chatSecretKeys({ phone: '0803', password: 'nope', nested: { otp: '123456' } }).sort(),
      ['nested.otp', 'password'],
    );
    assert.deepEqual(chatSecretKeys({ storage_state: { cookies: [] }, user_ref: 'photo:+234' }), []);
  });

  it('refuses a tool body that carries a one-time code', () => {
    assert.throws(() => assertNoChatSecret({ code: '4491' }), /never belongs in chat/);
  });

  it('allows an empty secret key, which is not a secret', () => {
    assert.doesNotThrow(() => assertNoChatSecret({ password: '  ', phone: '08030000000' }));
  });
});
