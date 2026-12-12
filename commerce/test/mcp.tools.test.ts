/**
 * The tool handlers' side of identity: a signed-in caller is already somebody, so
 * a tool that acts for a person must not make them name themselves as well.
 *
 * This is the half of the contract the HTTP tests cannot see — they prove the
 * endpoint passes the person down, these prove each tool picks them up.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CommerceClient } from '../src/sdk/client.ts';
import { createToolHandlers } from '../src/mcp/tools.ts';

/** A client that records what each call was asked to act for. */
function recorder() {
  const seen: Array<{ tool: string; userRef: string }> = [];
  const client = {
    async stockWallets(userRef: string) {
      seen.push({ tool: 'stockWallets', userRef });
      return { network: 'sepolia' as const, base: { configured: true, address: `0x${'11'.repeat(20)}`, reason: null, asset: 'USDC on Base' }, solana: { configured: true, address: 'So1anaWa11etAddre55', reason: null, asset: 'USDC on Solana' }, note: '' };
    },
    async stockPortfolio(userRef: string) {
      seen.push({ tool: 'stockPortfolio', userRef });
      return { positions: [], total_cost: '0.00', total_value: null, unrealized_pnl: null, unrealized_pct: null, week: { spent: '0.00', limit: '10.00', remaining: '10.00' }, summary: '' };
    },
  };
  return { seen, client: client as unknown as CommerceClient };
}

const text = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;

describe('a stock tool asked by a signed-in caller', async () => {
  it('reads this person’s wallets without being told who they are', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.stockWallets({});
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.deepEqual(seen, [{ tool: 'stockWallets', userRef: 'person-7' }]);
    assert.equal(((text(result) as { base: { address: string } }).base.address), `0x${'11'.repeat(20)}`);
  });

  it('prefers a user_ref the caller names over the signed-in one', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    await handlers.stockWallets({ user_ref: 'someone-else' });
    assert.deepEqual(seen, [{ tool: 'stockWallets', userRef: 'someone-else' }]);
  });

  it('refuses plainly when there is nobody to act for, instead of inventing a wallet', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = await handlers.stockWallets({}) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.match((text(result as never) as { message?: string }).message ?? '', /signed-in person/);
    assert.deepEqual(seen, [], 'nothing is asked of the API without a person');
  });

  it('treats every person tool the same way, so none of them asks twice', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    await handlers.stockPortfolio({});
    await handlers.stockWallets({});
    assert.deepEqual(seen.map((call) => call.userRef), ['person-7', 'person-7']);
  });
});
