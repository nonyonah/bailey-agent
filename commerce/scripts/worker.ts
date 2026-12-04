/**
 * The worker process: the one that moves orders without anyone poking them.
 *
 *   node scripts/worker.ts
 *
 * One tick at a time. A tick still running is skipped rather than queued, so a
 * slow store cannot pile work up, and the operator gets one line per tick.
 */
import { loadRuntimeConfig } from '../src/config.ts';
import { Worker } from '../src/jobs/worker.ts';

const config = loadRuntimeConfig();
const worker = new Worker({
  store: config.store,
  registry: config.registry,
  userSalt: config.userSalt,
  queue: config.queue,
  webhooks: config.webhooks,
  batch: Number(process.env.COMMERCE_WORKER_BATCH ?? 20),
  intervalMs: Number(process.env.COMMERCE_WORKER_INTERVAL_MS ?? 30_000),
  onTick: (report) => {
    const parts = [`settled=${report.settled}`, `advanced=${report.advanced}`, `delivered=${report.delivered}`];
    if (report.failed > 0) parts.push(`failed=${report.failed}`);
    process.stdout.write(`tick ${new Date().toISOString()} ${parts.join(' ')}\n`);
  },
});

const stop = worker.start();
process.stdout.write('commerce worker running\n');

let closing = false;
const shutdown = (signal: string) => {
  if (closing) return;
  closing = true;
  process.stdout.write(`${signal}: closing\n`);
  stop();
  config.store.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
