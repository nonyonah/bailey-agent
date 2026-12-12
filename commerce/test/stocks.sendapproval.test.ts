/**
 * A transfer is approved by a passkey, not by a flag in a request.
 *
 * These cover the parts a model cannot reach: the terms a link is signed over,
 * an approval that can be spent once and only inside its window, and the
 * challenge that cannot be replayed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { approveLink, readApproveLink } from '../src/api/limitslink.ts';
import { describeTerms, normaliseTerms, termsHash } from '../src/stocks/sendterms.ts';
import { APPROVAL_WINDOW_MS } from '../src/stocks/passkeys.ts';

const SALT = 'test-salt-0123456789abcdef0123456789';
const SECRET = 's'.repeat(40);
const TO = `0x${'b7'.repeat(20)}`;
const OTHER = `0x${'c1'.repeat(20)}`;
const TERMS = { chain: 'base' as const, asset: 'usdc' as const, to: TO, amount: '3' };

describe('the terms of one transfer', () => {
  it('hashes the same request the same way, whatever case it arrived in', () => {
    const lower = termsHash(TERMS);
    const louder = termsHash({ ...TERMS, to: TO.toUpperCase().replace('0X', '0x') });
    assert.equal(lower, louder);
  });

  it('is a different approval for a different recipient or amount', () => {
    assert.notEqual(termsHash(TERMS), termsHash({ ...TERMS, to: OTHER }));
    assert.notEqual(termsHash(TERMS), termsHash({ ...TERMS, amount: '4' }));
    assert.notEqual(termsHash(TERMS), termsHash({ ...TERMS, chain: 'solana' }));
  });

  it('keeps a Solana address exactly as written', () => {
    const address = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    assert.equal(normaliseTerms({ ...TERMS, chain: 'solana', to: address }).to, address);
  });

  it('says what is being approved in words a page can show', () => {
    assert.equal(describeTerms(TERMS), '3 USDC on Base');
    assert.equal(describeTerms({ ...TERMS, asset: 'native' }), '3 ETH on Base');
    assert.equal(describeTerms({ ...TERMS, chain: 'solana', asset: 'native' }), '3 SOL on Solana');
  });
});

describe('the link the page opens', () => {
  it('signs the terms, so the page cannot be made to show others', () => {
    const link = approveLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: 'u_aaaaaaaaaaaaaaaaaaaaaa', terms: TERMS });
    const url = new URL(link.url);
    assert.equal(url.pathname, '/approve');
    const read = (terms: typeof TERMS) =>
      readApproveLink({
        secret: SECRET,
        userRefHash: url.searchParams.get('u'),
        until: url.searchParams.get('until'),
        sig: url.searchParams.get('sig'),
        terms,
      });
    assert.deepEqual(read(TERMS), { ok: true, userRefHash: 'u_aaaaaaaaaaaaaaaaaaaaaa' });
    const changed = read({ ...TERMS, to: OTHER });
    assert.equal(changed.ok, false);
    assert.match(changed.ok === false ? changed.reason : '', /changed since it was made/);
  });

  it('stops working once the window has passed', () => {
    const now = 1_700_000_000_000;
    const link = approveLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: 'u_aaaaaaaaaaaaaaaaaaaaaa', terms: TERMS, now });
    const url = new URL(link.url);
    const later = readApproveLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      terms: TERMS,
      now: now + 16 * 60 * 1000,
    });
    assert.equal(later.ok, false);
  });
});

describe('an approval, in the database', () => {
  it('can be spent once, and only for the terms it names', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'send-approval-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('sender-1', SALT);
      const now = 1_700_000_000_000;
      assert.equal(await store.claimSendApproval(hash, termsHash(TERMS), APPROVAL_WINDOW_MS, now), false);
      await store.saveSendApproval(hash, termsHash(TERMS), now);
      assert.equal(await store.claimSendApproval(hash, termsHash({ ...TERMS, to: OTHER }), APPROVAL_WINDOW_MS, now), false);
      assert.equal(await store.claimSendApproval(hash, termsHash(TERMS), APPROVAL_WINDOW_MS, now), true);
      assert.equal(await store.claimSendApproval(hash, termsHash(TERMS), APPROVAL_WINDOW_MS, now), false, 'a second send needs a second approval');
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not outlive its window', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'send-window-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('sender-2', SALT);
      const now = 1_700_000_000_000;
      await store.saveSendApproval(hash, termsHash(TERMS), now);
      assert.equal(await store.claimSendApproval(hash, termsHash(TERMS), APPROVAL_WINDOW_MS, now + APPROVAL_WINDOW_MS), false);
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the challenge behind a ceremony', () => {
  it('is spent by the first assertion, so a replayed one finds nothing', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'send-challenge-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('sender-3', SALT);
      const now = 1_700_000_000_000;
      await store.saveStockChallenge({ id: 'ch_1', userRefHash: hash, kind: 'approve', challenge: 'abc', subject: termsHash(TERMS), expiresAt: now + 90_000 });
      const first = await store.takeStockChallenge('ch_1', hash, now);
      assert.deepEqual(first, { kind: 'approve', challenge: 'abc', subject: termsHash(TERMS) });
      assert.equal(await store.takeStockChallenge('ch_1', hash, now), null);
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('cannot be used past its own expiry', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'send-challenge-late-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('sender-4', SALT);
      const now = 1_700_000_000_000;
      await store.saveStockChallenge({ id: 'ch_2', userRefHash: hash, kind: 'register', challenge: 'abc', subject: null, expiresAt: now + 1_000 });
      assert.equal(await store.takeStockChallenge('ch_2', hash, now + 1_001), null);
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('a passkey, in the database', () => {
  it('is remembered with its counter and transports', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'send-passkey-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    try {
      const hash = store.userRefHash('sender-5', SALT);
      assert.equal(await store.stockPasskey(hash), null);
      await store.saveStockPasskey({
        userRefHash: hash,
        credentialId: 'cred-1',
        publicKey: new Uint8Array([1, 2, 3, 4]),
        counter: 0,
        transports: ['internal', 'hybrid'],
        now: 1_700_000_000_000,
      });
      const stored = await store.stockPasskey(hash);
      assert.equal(stored?.credentialId, 'cred-1');
      assert.deepEqual([...(stored?.publicKey ?? [])], [1, 2, 3, 4]);
      assert.deepEqual(stored?.transports, ['internal', 'hybrid']);
      await store.bumpStockPasskey(hash, 7);
      assert.equal((await store.stockPasskey(hash))?.counter, 7);
    } finally {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
