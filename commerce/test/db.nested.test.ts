import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';

describe('the local database', async () => {
  it('makes the folders above a nested file path', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-nested-'));
    // The development shape, and the one the e2e fixture uses: the folder the
    // database lives in does not exist yet.
    const store = new Store(path.join(directory, 'commerce', 'nested.db'));
    try {
      const developer = await store.registerDeveloper({ name: 'Nested', testMode: true });
      assert.match(developer.apiKey, /^bc_/);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
