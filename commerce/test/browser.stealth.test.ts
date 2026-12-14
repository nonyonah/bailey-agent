/**
 * The stealth launch, against a page that reads what a browser claims about itself.
 *
 * These are the checks a shop runs before it decides to render anything: whether
 * the browser admits to being driven, what languages it says it speaks, whether
 * the Chrome object exists. Plain headless Chromium fails two of them, which is
 * why Konga served an empty page until this launch was used.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PlaywrightProvider } from '../src/browser/session.ts';

let server: Server;
let origin: string;
let directory: string;

const PAGE = `<!doctype html><html><body><h1>a shop</h1></body></html>`;

describe('a browser that does not announce itself', () => {
  it('hides the automation flag, speaks the right languages and has a Chrome object', async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    directory = await mkdtemp(path.join(tmpdir(), 'stealth-'));
    const provider = new PlaywrightProvider({
      auditDir: path.join(directory, 'audit'),
      headless: true,
      allowLocalhttp: true,
      stealth: true,
    });
    try {
      const read = await provider.run(
        { userId: 'person-1', city: 'Lagos', device: 'desktop', allowlist: ['127.0.0.1'] },
        async (run) => {
          await run.open(origin);
          return run.page.evaluate(() => ({
            webdriver: String(navigator.webdriver),
            languages: navigator.languages,
            chrome: typeof (window as { chrome?: unknown }).chrome,
          }));
        },
      );
      assert.equal(read.webdriver, 'undefined');
      assert.ok(read.languages.includes('en-NG'));
      assert.equal(read.chrome, 'object');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});
