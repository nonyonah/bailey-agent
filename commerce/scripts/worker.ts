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
import { formatSmokeReport, smokeConfigFromEnv, type CheckoutsSmokeReport } from '../src/jobs/smoke.ts';

const config = loadRuntimeConfig();

/**
 * A scheduled buy nobody hears about is a bug report waiting to happen. When the
 * operator sets a notify URL, each finished plan run posts one small JSON body
 * there; without one the run is still recorded and readable over the API.
 */
const notifyUrl = process.env.COMMERCE_STOCKS_NOTIFY_URL ?? '';
const notify = async (notice: unknown) => {
  if (!notifyUrl) return;
  await fetch(notifyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(notice),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
};

/**
 * The daily must-pass checkout smoke: flows 1–5 up to just before any charge,
 * so a regression shows up before a person hits it. Turned off with
 * COMMERCE_SMOKE=off; the interval defaults to a day.
 */
const smokeNotifyUrl = process.env.COMMERCE_SMOKE_NOTIFY_URL ?? '';
const notifySmoke = async (report: CheckoutsSmokeReport) => {
  if (smokeNotifyUrl === '') return;
  await fetch(smokeNotifyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
};
const smokeOff = /^(off|0|false|no)$/i.test((process.env.COMMERCE_SMOKE ?? '').trim());
const smokeHours = Number(process.env.COMMERCE_SMOKE_INTERVAL_HOURS ?? 24);
const smokeIntervalMs = (Number.isFinite(smokeHours) && smokeHours > 0 ? smokeHours : 24) * 60 * 60_000;
const smoke = smokeOff
  ? undefined
  : {
      deps: {
        registry: config.registry,
        store: config.store,
        userSalt: config.userSalt,
        approvalSecret: config.approvalSecret,
        vault: config.vault,
        provider: config.provider,
        config: smokeConfigFromEnv(process.env),
      },
      intervalMs: smokeIntervalMs,
      onReport: (report: CheckoutsSmokeReport) => {
        process.stdout.write(`${formatSmokeReport(report)}\n`);
        void notifySmoke(report);
      },
    };

const worker = new Worker({
  store: config.store,
  registry: config.registry,
  userSalt: config.userSalt,
  queue: config.queue,
  webhooks: config.webhooks,
  ...(config.payout ? { payout: config.payout } : {}),
  batch: Number(process.env.COMMERCE_WORKER_BATCH ?? 20),
  intervalMs: Number(process.env.COMMERCE_WORKER_INTERVAL_MS ?? 30_000),
  stocks: { ...config.stocks, store: config.store, notify },
  // Order pages are read for orders the store lists; without a browser the pass
  // costs nothing and those orders wait for a caller's own observe.
  browser: config.provider,
  onObserve: (report) => {
    if (report.looked === 0) return;
    process.stdout.write(
      `observe ${new Date().toISOString()} looked=${report.looked} advanced=${report.advanced}` +
        `${report.failed > 0 ? ` failed=${report.failed}` : ''}\n`,
    );
  },
  onStocks: (report) => {
    if (report.due === 0) return;
    process.stdout.write(
      `stocks ${new Date().toISOString()} due=${report.due} bought=${report.bought} refused=${report.refused} failed=${report.failed}\n`,
    );
  },
  onTick: (report) => {
    const parts = [`settled=${report.settled}`, `advanced=${report.advanced}`, `delivered=${report.delivered}`];
    if (report.expired > 0) parts.push(`expired=${report.expired}`);
    if (report.failed > 0) parts.push(`failed=${report.failed}`);
    process.stdout.write(`tick ${new Date().toISOString()} ${parts.join(' ')}\n`);
  },
  ...(smoke === undefined ? {} : { smoke }),
});

const stop = worker.start();
process.stdout.write('commerce worker running\n');

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  process.stdout.write(`${signal}: closing\n`);
  stop();
  await config.store.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
