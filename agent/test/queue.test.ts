import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PersonQueue } from '../src/queue.ts';

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('the per-person queue', () => {
  it('runs one person’s messages in the order they arrived, one at a time', async () => {
    const queue = new PersonQueue();
    const log: string[] = [];
    let active = 0;
    let most = 0;
    const task = (label: string, ms: number): Promise<string> =>
      queue.run('2348012345678', async () => {
        active += 1;
        most = Math.max(most, active);
        log.push(`start ${label}`);
        await tick(ms);
        log.push(`end ${label}`);
        active -= 1;
        return label;
      });
    const results = await Promise.all([task('first', 30), task('second', 5), task('third', 1)]);
    assert.deepEqual(results, ['first', 'second', 'third']);
    assert.deepEqual(log, ['start first', 'end first', 'start second', 'end second', 'start third', 'end third']);
    assert.equal(most, 1);
  });

  it('runs two people’s work at the same time', async () => {
    const queue = new PersonQueue();
    const log: string[] = [];
    const slow = queue.run('a', async () => {
      log.push('a start');
      await tick(30);
      log.push('a end');
    });
    const quick = queue.run('b', async () => {
      log.push('b start');
      await tick(1);
      log.push('b end');
    });
    await Promise.all([slow, quick]);
    assert.deepEqual(log, ['a start', 'b start', 'b end', 'a end']);
    await queue.idle();
    assert.equal(queue.size, 0);
  });

  it('a turn that fails does not stop the next message from the same person', async () => {
    const queue = new PersonQueue();
    const first = queue.run('a', async () => {
      throw new Error('boom');
    });
    const second = queue.run('a', async () => 'ok');
    await assert.rejects(first, /boom/);
    assert.equal(await second, 'ok');
  });
});
