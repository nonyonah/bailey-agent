/**
 * Connect one Chowdeck customer, locally.
 *
 * Chowdeck identifies a client by the URL of its metadata document, so this serves
 * that document and the callback on the same public origin — a tunnel in front of
 * this process is the whole deployment. The tokens it receives are encrypted with a
 * key file and written where the tools script reads them; nothing is committed and
 * nothing is printed.
 *
 *   CHOWDECK_PUBLIC_URL=https://<tunnel> node scripts/chowdeck-connect.ts
 */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { ChowdeckConnections } from '../src/merchants/chowdeck/connection.ts';
import { FileConnectionStore } from '../src/merchants/chowdeck/filestore.ts';
import { CHOWDECK_CALLBACK_PATH, CHOWDECK_PRODUCTION, CHOWDECK_SANDBOX, clientMetadataDocument } from '../src/merchants/chowdeck/oauth.ts';

const workDir = path.join(homedir(), '.capy', 'work');
const keyFile = process.env.CHOWDECK_KEY_FILE ?? path.join(workDir, 'chowdeck.key');
const tokensFile = process.env.CHOWDECK_TOKENS_FILE ?? path.join(workDir, 'chowdeck.tokens.json');
const port = Number(process.env.CHOWDECK_CONNECT_PORT ?? 8787);
const publicUrl = String(process.env.CHOWDECK_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
const userRef = String(process.env.CHOWDECK_USER_REF ?? 'local-test').trim();
const environment = String(process.env.CHOWDECK_ENV ?? '').trim().toLowerCase() === 'production'
  ? CHOWDECK_PRODUCTION
  : CHOWDECK_SANDBOX;

if (publicUrl === '') {
  process.stderr.write('set CHOWDECK_PUBLIC_URL to the https origin this process is reachable at\n');
  process.exit(1);
}

async function key(): Promise<Buffer> {
  try {
    const existing = await readFile(keyFile);
    if (existing.length === 32) return existing;
  } catch {
    // First run: mint one and keep it out of the repository.
  }
  const minted = randomBytes(32);
  await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  await writeFile(keyFile, minted, { mode: 0o600 });
  return minted;
}

const connections = new ChowdeckConnections({
  store: new FileConnectionStore(tokensFile),
  key: await key(),
  environment,
  clientId: `${publicUrl}/oauth/client-metadata.json`,
  redirectUri: `${publicUrl}${CHOWDECK_CALLBACK_PATH}`,
});

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', publicUrl);
  const send = (status: number, type: string, body: string) => {
    response.writeHead(status, { 'content-type': type });
    response.end(body);
  };
  try {
    if (url.pathname === '/oauth/client-metadata.json') {
      return send(200, 'application/json', JSON.stringify(clientMetadataDocument({
        clientId: `${publicUrl}/oauth/client-metadata.json`,
        clientName: 'Bailey',
        redirectUris: [`${publicUrl}${CHOWDECK_CALLBACK_PATH}`],
      })));
    }
    if (url.pathname === CHOWDECK_CALLBACK_PATH) {
      const refused = url.searchParams.get('error') ?? '';
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      if (refused !== '') return send(400, 'text/html; charset=utf-8', `<h1>Not connected</h1><p>${refused}</p>`);
      if (code === '' || state === '') return send(400, 'text/html; charset=utf-8', '<h1>Not connected</h1><p>no code</p>');
      const done = await connections.finish({ code, state });
      process.stdout.write(`connected ${done.userRefHash} until ${new Date(done.expiresAt).toISOString()}\n`);
      return send(200, 'text/html; charset=utf-8', '<h1>Connected</h1><p>You can close this page and go back to the terminal.</p>');
    }
    return send(404, 'application/json', '{"error":"not_found"}');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'failed';
    process.stderr.write(`connect failed: ${message}\n`);
    return send(500, 'application/json', JSON.stringify({ error: message }));
  }
});

server.listen(port, '127.0.0.1', async () => {
  // The discovery call reaches the store, and this machine's network drops; a
  // failed start must not take the callback server down with it.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const started = await connections.start(userRef);
      process.stdout.write(`metadata: ${publicUrl}/oauth/client-metadata.json\n`);
      process.stdout.write(`open this and sign in to Chowdeck:\n\n${started.url}\n\n`);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'failed';
      process.stderr.write(`start attempt ${attempt} failed: ${message}\n`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  process.stderr.write('could not reach Chowdeck; the callback server is still listening\n');
});
