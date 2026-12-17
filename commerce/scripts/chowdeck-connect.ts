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
import { ChowdeckConnections, type ConnectionStore } from '../src/merchants/chowdeck/connection.ts';
import { CHOWDECK_PRODUCTION, CHOWDECK_SANDBOX, clientMetadataDocument } from '../src/merchants/chowdeck/oauth.ts';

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

/** A file-backed store, so a connection survives this process without a database. */
class FileConnectionStore implements ConnectionStore {
  readonly #file: string;
  constructor(file: string) {
    this.#file = file;
  }

  async #read(): Promise<Record<string, { iv: string; tag: string; data: string; savedAt: number; expiresAt: number }>> {
    try {
      return JSON.parse(await readFile(this.#file, 'utf8')) as Record<string, { iv: string; tag: string; data: string; savedAt: number; expiresAt: number }>;
    } catch {
      return {};
    }
  }

  async #write(value: unknown): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    await writeFile(this.#file, JSON.stringify(value, null, 2), { mode: 0o600 });
  }

  async saveOauthConnection(connection: { userRefHash: string; provider: string; iv: string; tag: string; data: string; savedAt: number; expiresAt: number }): Promise<void> {
    const all = await this.#read();
    all[`${connection.userRefHash}|${connection.provider}`] = {
      iv: connection.iv,
      tag: connection.tag,
      data: connection.data,
      savedAt: connection.savedAt,
      expiresAt: connection.expiresAt,
    };
    await this.#write(all);
  }

  async oauthConnection(userRefHash: string, provider: string) {
    const all = await this.#read();
    return all[`${userRefHash}|${provider}`] ?? null;
  }

  async deleteOauthConnection(userRefHash: string, provider: string): Promise<boolean> {
    const all = await this.#read();
    const key = `${userRefHash}|${provider}`;
    if (!(key in all)) return false;
    delete all[key];
    await this.#write(all);
    return true;
  }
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
  redirectUri: `${publicUrl}/oauth/callback`,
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
        redirectUris: [`${publicUrl}/oauth/callback`],
      })));
    }
    if (url.pathname === '/oauth/callback') {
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
