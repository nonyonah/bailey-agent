#!/usr/bin/env node
/**
 * The remote MCP surface on its own port, so publishing it to the internet
 * exposes the tools that require a Clerk sign-in — and nothing else. The commerce
 * API stays on loopback and is reached with a server-side key over localhost.
 *
 *   COMMERCE_MCP_PUBLIC_URL=https://… CLERK_ISSUER=https://….clerk.accounts.dev \
 *   COMMERCE_MCP_API_KEY=… COMMERCE_API_URL=http://127.0.0.1:8787 \
 *   node scripts/mcp-http.ts
 */
import { createServer } from 'node:http';
import { createMcpHttp } from '../src/mcp/http.ts';
import { mcpHttpFromEnv } from '../src/config.ts';

const config = mcpHttpFromEnv(process.env);
if (!config) {
  const missing = ['COMMERCE_MCP_PUBLIC_URL', 'CLERK_ISSUER']
    .filter((name) => (process.env[name] ?? '').trim() === '')
    .join(' and ');
  process.stderr.write(`Set ${missing} to serve MCP over HTTP.\n`);
  process.exit(2);
}
const apiKey = process.env.COMMERCE_MCP_API_KEY ?? '';
if (apiKey.length < 20) {
  process.stderr.write('Set COMMERCE_MCP_API_KEY (20+ characters): the developer key the tools call the API with.\n');
  process.exit(2);
}
const apiUrl = process.env.COMMERCE_API_URL ?? 'http://127.0.0.1:8787';
const port = Number(process.env.COMMERCE_MCP_PORT ?? 8790);
const host = process.env.COMMERCE_MCP_HOST ?? '127.0.0.1';

const mcp = createMcpHttp({ publicUrl: config.publicUrl, apiUrl, apiKey, clerk: config.clerk });

const server = createServer((request, response) => {
  mcp.handle(request, response).then((claimed) => {
    if (claimed) return;
    if (request.url === '/healthz') {
      const body = JSON.stringify({ ok: true, service: 'bailey-mcp', at: new Date().toISOString() });
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      response.end(body);
      return;
    }
    const body = JSON.stringify({ error: 'not_found', message: 'this server serves /mcp and its metadata' });
    response.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    response.end(body);
  });
});

server.listen(port, host, () => {
  process.stdout.write(`bailey mcp on http://${host}:${port}/mcp for ${config.publicUrl}\n`);
});

const shutdown = (signal: string) => {
  process.stdout.write(`${signal}: closing\n`);
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
