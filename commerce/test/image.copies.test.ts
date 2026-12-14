/**
 * The image carries the signing scripts by name, and a name missing from that list
 * is invisible everywhere except production.
 *
 * That is exactly how the first real transfer failed: `send-stock-swap.mjs` imports
 * `transfer-shape.mjs`, the Dockerfile listed every script but that one, and the
 * signer died with a missing module while every test in this suite passed — because
 * tests run against the source tree, where the file is present.
 *
 * So this reads the Dockerfile the way the build does and follows the imports.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const commerce = path.join(import.meta.dirname, '..');
const repo = path.join(commerce, '..');
const signers = path.join(repo, 'integrations', 'privy');

/** The .mjs files the Dockerfile copies into the image. */
async function copied(): Promise<Set<string>> {
  const dockerfile = await readFile(path.join(commerce, 'Dockerfile'), 'utf8');
  const names = new Set<string>();
  for (const match of dockerfile.matchAll(/integrations\/privy\/([A-Za-z0-9._-]+\.mjs)/g)) {
    names.add(match[1] as string);
  }
  return names;
}

/** The sibling modules one script imports by relative path. */
async function importsOf(name: string): Promise<string[]> {
  const source = await readFile(path.join(signers, name), 'utf8');
  return [...source.matchAll(/from\s+['"]\.\/([A-Za-z0-9._-]+\.mjs)['"]/g)].map((match) => match[1] as string);
}

describe('the image the signer runs in', async () => {
  it('carries the scripts the deployment actually launches', async () => {
    const names = await copied();
    for (const expected of ['authorization.mjs', 'send-stock-swap.mjs', 'send-solana-swap.mjs']) {
      assert.ok(names.has(expected), `${expected} is launched by the API but the image does not copy it`);
    }
  });

  it('carries every module those scripts import, transitively', async () => {
    const names = await copied();
    const seen = new Set<string>();
    const queue = [...names];
    while (queue.length > 0) {
      const name = queue.pop() as string;
      if (seen.has(name)) continue;
      seen.add(name);
      for (const dependency of await importsOf(name)) {
        assert.ok(
          names.has(dependency),
          `${name} imports ./${dependency}, which the Dockerfile does not copy into the image`,
        );
        queue.push(dependency);
      }
    }
  });

  it('copies every module the signer directory holds, except tests and operator one-offs', async () => {
    const names = await copied();
    const present = (await readdir(signers)).filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs'));
    // A script the image runs must be listed; the operator tools (provisioning,
    // wallet assignment, the manual test sender) are run from a checkout instead.
    const operator = new Set(['provision.mjs', 'assign-agent-wallets.mjs', 'replace-wallet.mjs', 'send-test.mjs', 'send-test-core.mjs']);
    const missing = present.filter((file) => !operator.has(file) && !names.has(file));
    assert.deepEqual(missing, [], `the image is missing ${missing.join(', ')}`);
  });
});
