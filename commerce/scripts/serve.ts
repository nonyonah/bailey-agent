/**
 * The API process. Boots from the same runtime config the worker uses, so the two
 * cannot disagree about the database, the salt or which merchants exist.
 *
 *   node scripts/serve.ts
 *
 * Nothing here starts the worker: slow merchant work belongs in its own process
 * (scripts/worker.ts), so a store that takes forty seconds cannot hold a request.
 */
import { isPlaceholderHost, loadRuntimeConfig } from '../src/config.ts';
import { createApiServer } from '../src/api/server.ts';
import { webAppAt } from '../src/api/web.ts';
import { createMcpHttp } from '../src/mcp/http.ts';
import { checkSignInApplication } from '../src/mcp/oauth.ts';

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
      solanaEnabled: config.stocks.solanaEnabled,
    })
  : undefined;

// A sign-in application from another Clerk instance fails only when a person tries
// to connect, so this says it at boot instead of leaving it to be discovered.
const signIn = config.mcpHttp
  ? await checkSignInApplication({
      issuer: config.mcpHttp.clerk.issuer,
      publicUrl: config.mcpHttp.publicUrl,
      client: config.mcpHttp.oauthClient,
    })
  : undefined;
if (signIn === 'unregistered') {
  process.stdout.write(
    `sign-in is misconfigured: CLERK_OAUTH_CLIENT_ID is not registered with ${config.mcpHttp?.clerk.issuer}, so a person connecting an agent gets invalid_client\n`,
  );
} else if (signIn) {
  process.stdout.write(`sign-in: ${signIn} against ${config.mcpHttp?.clerk.issuer}\n`);
}

// Every link a person opens (an order approval, a passkey, a card page, their
// limits) and the passkey's own rpID and expected origin come from one public
// base URL — never from the host an internal call happened to arrive on. A
// placeholder or malformed value is skipped rather than sent to a person.
const publicBase = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed === '' || isPlaceholderHost(trimmed)) return '';
  try {
    return new URL(/^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).origin;
  } catch {
    return '';
  }
};
const publicUrl = publicBase(process.env.PUBLIC_BASE_URL ?? '')
  || publicBase(process.env.COMMERCE_PUBLIC_URL ?? '')
  || publicBase(config.mcpHttp?.publicUrl ?? '')
  || config.reviewBaseUrl;

// Every domain this deployment serves pages on, so a passkey made on any of
// them works there: the public base, the host the platform assigned, and any
// extra origins the operator lists (comma-separated).
const hostOrigin = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  const withScheme = /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    return '';
  }
};
const passkeyOrigins = [
  hostOrigin(process.env.PUBLIC_BASE_URL ?? ''),
  hostOrigin(process.env.COMMERCE_PUBLIC_URL ?? ''),
  hostOrigin(process.env.COMMERCE_REVIEW_BASE_URL ?? ''),
  hostOrigin(process.env.RAILWAY_PUBLIC_DOMAIN ?? ''),
  hostOrigin(process.env.RENDER_EXTERNAL_URL ?? ''),
  hostOrigin(process.env.COMMERCE_MCP_PUBLIC_URL ?? ''),
  ...(process.env.COMMERCE_PASSKEY_ORIGINS ?? '').split(',').map(hostOrigin),
].filter((origin) => origin !== '');

// A passkey saved before domains were recorded was made on the host the
// deployment was reachable at then (the platform's own host, before the public
// base URL took over): give it that domain so it keeps working there and is not
// counted on any other.
const legacyPasskeyHost = (() => {
  for (const value of [process.env.RAILWAY_PUBLIC_DOMAIN ?? '', process.env.RENDER_EXTERNAL_URL ?? '']) {
    const origin = hostOrigin(value);
    if (origin !== '') return new URL(origin).hostname.toLowerCase();
  }
  return '';
})();
if (legacyPasskeyHost !== '') {
  const adopted = await config.store.adoptLegacyPasskeys(legacyPasskeyHost).catch(() => 0);
  if (adopted > 0) process.stdout.write(`adopted ${adopted} passkey(s) for ${legacyPasskeyHost}\n`);
}

// The compiled web app. It is built from frontend/ into frontend/dist in a
// checkout, and copied to /app/web in the image.
const webDir = (process.env.COMMERCE_WEB_DIR ?? '').trim() || new URL('../../frontend/dist/', import.meta.url).pathname;

const server = createApiServer({
  store: config.store,
  registry: config.registry,
  provider: config.provider,
  userSalt: config.userSalt,
  approvalSecret: config.approvalSecret,
  reviewBaseUrl: config.reviewBaseUrl,
  caps: () => config.caps,
  fx: config.fx,
  webhooks: config.webhooks,
  queue: config.queue,
  vault: config.vault,
  ...(config.crossmintJwks ? { crossmintJwks: config.crossmintJwks } : {}),
  vaultSessions: config.vaultSessions,
  vaultPresets: config.vaultPresets,
  vaultCheckouts: config.vaultCheckouts,
  vaultWebhook: config.vaultWebhook,
  ...(config.payments ? { payments: config.payments } : {}),
  ...(config.payout ? { payout: config.payout } : {}),
  stocks: config.stocks,
  signup: config.signup,
  ...(publicUrl ? { publicUrl } : {}),
  ...(passkeyOrigins.length > 0 ? { passkeyOrigins } : {}),
  web: webAppAt(webDir),
  ...(mcpHttp ? { mcpHttp } : {}),
  ...(signIn ? { signIn } : {}),
  ...(config.chowdeck ? { chowdeck: config.chowdeck } : {}),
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
