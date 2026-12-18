/**
 * What a connected Chowdeck customer can actually do.
 *
 * Reads the tokens the connect script stored, initializes one MCP session, and
 * prints the tools the server exposes with their real schemas. With an argument it
 * calls one tool and prints what came back — the only way to learn these shapes
 * without guessing.
 *
 *   node scripts/chowdeck-tools.ts
 *   node scripts/chowdeck-tools.ts call get_saved_addresses '{}'
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ChowdeckConnections } from '../src/merchants/chowdeck/connection.ts';
import { FileConnectionStore } from '../src/merchants/chowdeck/filestore.ts';
import { ChowdeckMcpClient } from '../src/merchants/chowdeck/client.ts';
import { CHOWDECK_CALLBACK_PATH, CHOWDECK_PRODUCTION, CHOWDECK_SANDBOX } from '../src/merchants/chowdeck/oauth.ts';

const workDir = path.join(homedir(), '.capy', 'work');
const keyFile = process.env.CHOWDECK_KEY_FILE ?? path.join(workDir, 'chowdeck.key');
const tokensFile = process.env.CHOWDECK_TOKENS_FILE ?? path.join(workDir, 'chowdeck.tokens.json');
const publicUrl = String(process.env.CHOWDECK_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
const userRef = String(process.env.CHOWDECK_USER_REF ?? 'local-test').trim();
const environment = String(process.env.CHOWDECK_ENV ?? '').trim().toLowerCase() === 'production'
  ? CHOWDECK_PRODUCTION
  : CHOWDECK_SANDBOX;

if (publicUrl === '') {
  process.stderr.write('set CHOWDECK_PUBLIC_URL to the origin the client id was made from\n');
  process.exit(1);
}

const connections = new ChowdeckConnections({
  store: new FileConnectionStore(tokensFile),
  key: await readFile(keyFile),
  environment,
  clientId: `${publicUrl}/oauth/client-metadata.json`,
  redirectUri: `${publicUrl}${CHOWDECK_CALLBACK_PATH}`,
});

// The token is read per request, so a refresh mid-session is picked up.
const current = async () => {
  const tokens = await connections.tokens(userRef);
  if (!tokens) throw new Error('no connection for this user; run scripts/chowdeck-connect.ts first');
  return tokens.accessToken;
};

const client = new ChowdeckMcpClient({ endpoint: environment.resource, accessToken: current });
const started = await client.initialize();
process.stdout.write(`server: ${JSON.stringify(started.serverInfo)} protocol ${started.protocolVersion}\n`);

const [command, toolName, rawArgs] = process.argv.slice(2);
if (command === 'call') {
  if (!toolName) {
    process.stderr.write('usage: chowdeck-tools.ts call <tool> [json]\n');
    process.exit(1);
  }
  const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  const result = await client.callTool(toolName, args);
  process.stdout.write(`${JSON.stringify({ content: result.content, structured: result.structured }, null, 2)}\n`);
} else {
  const tools = await client.listTools();
  process.stdout.write(`${tools.length} tools\n\n`);
  for (const tool of tools) {
    process.stdout.write(`${tool.name}\n  ${tool.description ?? ''}\n`);
    if (tool.inputSchema) {
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string }>;
      const required = Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : [];
      for (const [name, spec] of Object.entries(properties)) {
        process.stdout.write(`    ${name}${required.includes(name) ? '*' : ''}: ${spec.type ?? ''} ${spec.description ?? ''}\n`);
      }
    }
    process.stdout.write('\n');
  }
}

await client.close();
