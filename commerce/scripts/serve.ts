/**
 * The API process. Boots from the same runtime config the worker uses, so the two
 * cannot disagree about the database, the salt or which merchants exist.
 *
 *   node scripts/serve.ts
 *
 * Nothing here starts the worker: slow merchant work belongs in its own process
 * (scripts/worker.ts), so a store that takes forty seconds cannot hold a request.
 */
import { loadRuntimeConfig } from '../src/config.ts';
import { createApiServer } from '../src/api/server.ts';

const config = loadRuntimeConfig();
const server = createApiServer({
  store: config.store,
  registry: config.registry,
  userSalt: config.userSalt,
  approvalSecret: config.approvalSecret,
  reviewBaseUrl: config.reviewBaseUrl,
  caps: () => config.caps,
  webhooks: config.webhooks,
  queue: config.queue,
  vault: config.vault,
  vaultSessions: config.vaultSessions,
  vaultUsers: config.vaultUsers,
});

server.listen(config.port, config.host, () => {
  process.stdout.write(
    `commerce api on http://${config.host}:${config.port} — console at /console, health at /healthz\n`,
  );
});

const shutdown = (signal: string) => {
  process.stdout.write(`${signal}: closing\n`);
  server.close(() => {
    config.store.close();
    process.exit(0);
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
