import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MerchantQueue } from '../src/jobs/queue.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('merchant queue', async () => {
  it('runs different merchants at the same time and one merchant in order', async () => {
    const queue = new MerchantQueue({ concurrency: 2 });
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const job = (merchant: string, id: string, gate?: Promise<void>) => async () => {
      running += 1;
      peak = Math.max(peak, running);
      order.push(`${merchant}:${id}:start`);
      await gate;
      order.push(`${merchant}:${id}:end`);
      running -= 1;
      return id;
    };

    const gateA = deferred();
    const one = queue.run('jumia', job('jumia', '1', gateA.promise));
    const two = queue.run('jumia', job('jumia', '2'));
    const other = queue.run('konga', job('konga', '1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order.filter((line) => line.startsWith('jumia')), ['jumia:1:start']);
    assert.ok(order.includes('konga:1:end'), 'another store is not blocked by this one');
    gateA.resolve();
    assert.deepEqual(await Promise.all([one, two, other]), ['1', '2', '1']);
    assert.ok(order.indexOf('jumia:1:end') < order.indexOf('jumia:2:start'));
    assert.equal(peak <= 2, true);
  });

  it('keeps to the global concurrency ceiling', async () => {
    const queue = new MerchantQueue({ concurrency: 1 });
    const first = deferred();
    const one = queue.run('jumia', async () => {
      await first.promise;
      return 'one';
    });
    let started = false;
    const two = queue.run('konga', async () => {
      started = true;
      return 'two';
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(started, false);
    first.resolve();
    assert.equal(await one, 'one');
    assert.equal(await two, 'two');
    assert.equal(started, true);
  });

  it('refuses a job that overruns as unknown, and keeps the queue usable', async () => {
    const queue = new MerchantQueue({ timeoutMs: 20 });
    await assert.rejects(
      () => queue.run('jumia', () => new Promise(() => undefined)),
      (error: Error & { code?: string }) => error.code === 'store_unavailable',
    );
    assert.equal(await queue.run('jumia', async () => 'next'), 'next');
  });

  it('does not let a failure poison the next job for that merchant', async () => {
    const queue = new MerchantQueue({ concurrency: 1 });
    await assert.rejects(() => queue.run('jumia', async () => Promise.reject(new Error('boom'))), /boom/);
    assert.equal(await queue.run('jumia', async () => 'fine'), 'fine');
    assert.equal(queue.active, 0);
  });

  it('gives a named merchant its own longer window', async () => {
    const queue = new MerchantQueue({ timeoutMs: 20, timeouts: { opencommerce: 200 } });
    await assert.rejects(
      () => queue.run('jumia', () => new Promise(() => undefined)),
      (error: Error & { code?: string }) => error.code === 'store_unavailable',
    );
    assert.equal(
      await queue.run('opencommerce', async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return 'slow but fine';
      }),
      'slow but fine',
    );
  });
});
