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
import { createMcpHttp } from '../src/mcp/http.ts';

const config = loadRuntimeConfig();

/**
 * The remote MCP endpoint calls this same API over loopback with a server-side
 * key, so a signed-in person's tool calls land on their own records.
 */
const mcpKey = process.env.COMMERCE_MCP_API_KEY ?? '';
if (config.mcpHttp && mcpKey.length < 20) {
  throw new Error('COMMERCE_MCP_API_KEY must be set (20+ characters) when the remote MCP endpoint is on');
}
if (config.mcpHttp && mcpKey !== '') {
  // The tools call this API with that key, so the key has to belong to somebody:
  // provision it rather than leave a deployment where every tool call is a 401.
  const server = await config.store.ensureDeveloperKey(mcpKey, 'mcp server');
  process.stdout.write(`mcp server key belongs to ${server.id}\n`);
}
const mcpHttp = config.mcpHttp
  ? createMcpHttp({
      publicUrl: config.mcpHttp.publicUrl,
      apiUrl: `http://${config.host}:${config.port}`,
      apiKey: mcpKey,
      clerk: config.mcpHttp.clerk,
      oauthClient: config.mcpHttp.oauthClient,
      guest: config.mcpHttp.guest,
    })
  : undefined;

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
  stocks: config.stocks,
  signup: config.signup,
  ...(mcpHttp ? { mcpHttp } : {}),
});

server.listen(config.port, config.host, () => {
  process.stdout.write(
    `commerce api on http://${config.host}:${config.port} — console at /console, health at /healthz\n`,
  );
});

const shutdown = async (signal: string) => {
  process.stdout.write(`${signal}: closing\n`);
  server.close(() => {
    void config.store.close().finally(() => process.exit(0));
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
