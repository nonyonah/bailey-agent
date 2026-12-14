/**
 * The Solana signer decides a cluster in two places, and they have to be the same
 * one the caller asked for.
 *
 * A transfer used to sign on `SOLANA_MAINNET` whatever `cluster` the request named,
 * so a devnet transaction was handed to Privy as mainnet, Privy answered 400, and
 * the person saw "Privy refused the request" for a send that had nothing wrong with
 * it. The script is a CLI with no seam to stub, so this holds the source still the
 * way the image test holds the Dockerfile still.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const script = path.join(import.meta.dirname, '..', '..', 'integrations', 'privy', 'send-solana-swap.mjs');

/** The transfer branch, from its own condition to the next one. */
async function transferBranch(): Promise<string> {
  const source = await readFile(script, 'utf8');
  const start = source.indexOf("request.kind === 'transfer'");
  assert.ok(start > 0, 'the Solana signer no longer has a transfer branch');
  const end = source.indexOf('} else {', start);
  return source.slice(start, end === -1 ? undefined : end);
}

describe('the Solana signer’s transfer branch', async () => {
  it('signs on the cluster the caller named, not mainnet by default', async () => {
    const branch = await transferBranch();
    assert.match(branch, /CLUSTERS\[request\.cluster/, 'the transfer branch must read the cluster the request names');
    assert.doesNotMatch(branch, /caip2:\s*SOLANA_MAINNET/, 'a transfer signed as mainnet cannot land on devnet');
  });

  it('checks the answer came back on that same cluster', async () => {
    const branch = await transferBranch();
    assert.match(branch, /result\.caip2\s*!==\s*cluster/, 'a transaction signed on the wrong cluster must be refused');
  });
});
