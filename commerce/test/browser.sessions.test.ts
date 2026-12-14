/**
 * A browser session that survives the box it was opened on.
 *
 * The Jumia run used to keep its cookies in a folder beside the database, which
 * meant a session only existed on the machine that created it. The vault is now
 * a row, encrypted with a key that is not in the database, so any instance can
 * resume a login and a dump of the table is not a set of logins.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/core/store.ts';
import { SqlSessionStore } from '../src/browser/session.ts';
import { browserFromEnv } from '../src/browser/remote.ts';

const STATE = {
  cookies: [{ name: 'sid', value: 'abc', domain: '.jumia.com.ng', path: '/', expires: -1, httpOnly: true, secure: true }],
  origins: [],
};

function vault(): { store: Store; sessions: SqlSessionStore; close: () => Promise<void> } {
  const dir = mkdtempSync(path.join(tmpdir(), 'bailey-sessions-'));
  const store = new Store(path.join(dir, 'sessions.db'));
  const sessions = new SqlSessionStore({ store, key: randomBytes(32) });
  return {
    store,
    sessions,
    close: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('a session in the database', () => {
  it('comes back the way it went in', async () => {
    const { sessions, close } = vault();
    try {
      const now = Date.now();
      await sessions.save('person-1', { state: STATE, expiresAt: now + 60_000, city: 'Lagos', device: 'desktop' }, now);
      const saved = await sessions.load('person-1', now + 1_000);
      assert.ok(saved);
      assert.deepEqual(saved.state, STATE);
      assert.equal(saved.city, 'Lagos');
      assert.equal(saved.device, 'desktop');
    } finally {
      await close();
    }
  });

  it('is stored as ciphertext, so the table is not a list of logins', async () => {
    const { store, sessions, close } = vault();
    try {
      await sessions.save('person-1', { state: STATE, expiresAt: Date.now() + 60_000, city: 'Lagos', device: 'desktop' });
      const row = await store.browserSession('person-1');
      assert.ok(row);
      assert.ok(!row.data.includes('jumia'), 'the cookie domain must not be readable in the row');
      assert.ok(!row.data.includes('sid'));
    } finally {
      await close();
    }
  });

  it('refuses a row another key wrote', async () => {
    const { store, sessions, close } = vault();
    try {
      await sessions.save('person-1', { state: STATE, expiresAt: Date.now() + 60_000, city: 'Lagos', device: 'desktop' });
      const other = new SqlSessionStore({ store, key: randomBytes(32) });
      await assert.rejects(() => other.load('person-1'), /integrity check/);
    } finally {
      await close();
    }
  });

  it('is gone once it has run out', async () => {
    const { store, sessions, close } = vault();
    try {
      const now = Date.now();
      await sessions.save('person-1', { state: STATE, expiresAt: now + 1_000, city: 'Lagos', device: 'desktop' }, now);
      assert.equal(await sessions.load('person-1', now + 5_000), null);
      assert.equal(await store.browserSession('person-1'), null, 'a lapsed session is deleted, not left to rot');
    } finally {
      await close();
    }
  });

  it('refuses to save one that has already lapsed', async () => {
    const { sessions, close } = vault();
    try {
      const now = Date.now();
      await assert.rejects(
        () => sessions.save('person-1', { state: STATE, expiresAt: now - 1, city: 'Lagos', device: 'desktop' }, now),
        /already expired/,
      );
    } finally {
      await close();
    }
  });

  it('deletes on request and purges what expired', async () => {
    const { sessions, close } = vault();
    try {
      const now = Date.now();
      await sessions.save('a', { state: STATE, expiresAt: now + 60_000, city: 'Lagos', device: 'desktop' }, now);
      await sessions.save('b', { state: STATE, expiresAt: now + 60_000, city: 'Abuja', device: 'mobile' }, now);
      assert.equal(await sessions.delete('a'), true);
      assert.equal(await sessions.delete('a'), false);
      assert.equal(await sessions.purgeExpired(now + 120_000), 1);
      assert.equal(await sessions.load('b', now), null);
    } finally {
      await close();
    }
  });
});

describe('choosing where the browser runs', () => {
  it('stays local when nothing is configured', () => {
    assert.equal(browserFromEnv({}), null);
  });

  it('connects to any CDP endpoint', () => {
    const connect = browserFromEnv({ COMMERCE_BROWSER_CDP_URL: 'wss://browser.example/session' });
    assert.equal(typeof connect, 'function');
  });

  it('refuses a plain http endpoint, which is not CDP', () => {
    assert.throws(() => browserFromEnv({ COMMERCE_BROWSER_CDP_URL: 'https://browser.example' }), /ws:\/\//);
  });

  it('needs both Browserbase values or neither', () => {
    assert.throws(() => browserFromEnv({ BROWSERBASE_API_KEY: 'k' }), /together/);
    assert.equal(typeof browserFromEnv({ BROWSERBASE_API_KEY: 'k', BROWSERBASE_PROJECT_ID: 'p' }), 'function');
  });
});
