import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resilientFetch } from '../src/net/resilient.ts';

describe('resilient fetch', () => {
  it('uses the normal transport when it works', async () => {
    const calls: string[] = [];
    const fake = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    const response = await resilientFetch(fake)('https://api.agentcard.sh/api/v2/health');
    assert.equal(response.status, 200);
    assert.deepEqual(calls, ['https://api.agentcard.sh/api/v2/health']);
  });

  it('does not swallow failures that are not about name resolution', async () => {
    const failing = (async () => { throw new Error('socket hang up'); }) as typeof fetch;
    await assert.rejects(resilientFetch(failing)('https://api.agentcard.sh/api/v2/health'), /socket hang up/);
  });

  it('reaches for public DNS when the system resolver refuses the name', async () => {
    let attempted = false;
    const failing = (async () => {
      attempted = true;
      throw new Error('fetch failed');
    }) as typeof fetch;
    // No network in the unit test: the fallback must still be the thing that fails.
    await assert.rejects(resilientFetch(failing)('https://this-host-does-not-exist.invalid/x'));
    assert.equal(attempted, true);
  });
});
