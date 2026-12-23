import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentStore } from '../src/store.ts';

// One database for the file: PGlite is Postgres compiled to WebAssembly, and
// starting it per test is the slowest thing here.
let directory = '';
let store: AgentStore;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-agent-store-'));
  store = await AgentStore.open(path.join(directory, 'agent.db'));
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('the WhatsApp store', () => {
  it('claims a message id once, so a redelivered webhook is not a second message', async () => {
    assert.equal(await store.claimMessage('wamid.1', '2348012345678', 1000), true);
    assert.equal(await store.claimMessage('wamid.1', '2348012345678', 1001), false);
    assert.equal(await store.claimMessage('wamid.2', '2348012345678', 1002), true);
  });

  it('links a number to one account and keeps the first answer', async () => {
    assert.equal(await store.identity('2348012345678'), null);
    assert.equal(await store.linkIdentity('2348012345678', 'user_first', 1000), 'user_first');
    assert.equal(await store.linkIdentity('2348012345678', 'user_second', 1001), 'user_first');
    assert.equal(await store.identity('2348012345678'), 'user_first');
  });

  it('keeps the conversation and when the person last wrote', async () => {
    assert.deepEqual(await store.session('2348012345678'), { messages: [], lastInboundAt: null });
    await store.touchInbound('2348012345678', 5000);
    await store.saveSession(
      '2348012345678',
      [
        { role: 'user', content: 'two packs of AA batteries' },
        { role: 'assistant', content: 'From Chowdeck, ₦4,200. Buy it?' },
      ],
      6000,
    );
    const session = await store.session('2348012345678');
    assert.equal(session.lastInboundAt, 5000);
    assert.deepEqual(session.messages, [
      { role: 'user', content: 'two packs of AA batteries' },
      { role: 'assistant', content: 'From Chowdeck, ₦4,200. Buy it?' },
    ]);
    // A second message moves the window; the words from before stay.
    await store.touchInbound('2348012345678', 7000);
    assert.equal((await store.session('2348012345678')).lastInboundAt, 7000);
    assert.equal((await store.session('2348012345678')).messages.length, 2);
  });

  it('resolves a short link once it exists and before it expires', async () => {
    assert.equal(await store.linkTarget('tok_12345678', 1000), null);
    await store.saveLink({ token: 'tok_12345678', url: 'https://review.bailey.test/approve?order=1', createdAt: 1000, expiresAt: 2000 });
    assert.equal(await store.linkTarget('tok_12345678', 1500), 'https://review.bailey.test/approve?order=1');
    assert.equal(await store.linkTarget('tok_12345678', 2000), null);
  });
});
