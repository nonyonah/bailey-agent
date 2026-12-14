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
    async stockLimits(userRef: string) {
      seen.push({ tool: 'stockLimits', userRef });
      return {
        limits: { buy_per_usd: '2.00', buy_weekly_usd: '10.00', send_usdc: '25', send_eth: '0.05', send_sol: '0.05', updated_at: null },
        fields: [],
        url: 'https://bailey.test/limits?u=' + 'a'.repeat(40),
        expires_at: '2026-12-19T00:00:00.000Z',
        note: '',
      };
    },
    async stockBalance(userRef: string) {
      seen.push({ tool: 'stockBalance', userRef });
      return {
        network: 'sepolia' as const,
        read_on: 'mainnet' as const,
        base: { chain: 'base' as const, address: `0x${'11'.repeat(20)}`, native_symbol: 'ETH', native: '0', usdc: '0', read_on: 'mainnet' as const, error: null },
        solana: { chain: 'solana' as const, address: 'So1anaWa11etAddre55', native_symbol: 'SOL', native: '0', usdc: '0', read_on: 'mainnet' as const, error: null },
        note: '',
      };
    },
    async sendStock(input: { userRef: string; chain: string; asset: string; to: string; amount: string; confirm?: boolean }) {
      seen.push({ tool: 'sendStock', userRef: input.userRef });
      return { sent: false, mock: true, chain: input.chain, asset: input.asset, to: input.to, amount: input.amount, symbol: 'USDC', from: `0x${'11'.repeat(20)}`, signature: null, explorer: null, reason: 'the demo network signs nothing' };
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

  it('reads what the wallets hold for the signed-in person', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.stockBalance({});
    assert.deepEqual(seen, [{ tool: 'stockBalance', userRef: 'person-7' }]);
    assert.equal((text(result) as { read_on: string }).read_on, 'mainnet');
  });

  it('hands over the person’s own limits and the page that changes them', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.stockLimits({});
    assert.deepEqual(seen, [{ tool: 'stockLimits', userRef: 'person-7' }]);
    const body = text(result) as { limits: { buy_per_usd: string }; url: string };
    assert.equal(body.limits.buy_per_usd, '2.00');
    assert.match(body.url, /\/limits\?u=/);
  });

  it('sends only when there is a person to send for, and says when nothing moved', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.stockSend({ chain: 'base', asset: 'usdc', to: `0x${'b7'.repeat(20)}`, amount: '2', confirm: true });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.deepEqual(seen, [{ tool: 'sendStock', userRef: 'person-7' }]);
    assert.equal((text(result) as { sent: boolean }).sent, false);

    const anonymous = createToolHandlers({ client });
    const refused = (await anonymous.stockSend({ chain: 'base', asset: 'usdc', to: `0x${'b7'.repeat(20)}`, amount: '2' })) as { isError?: boolean };
    assert.equal(refused.isError, true);
    assert.equal(seen.length, 1, 'no send is attempted without a person');
  });

  it('treats every person tool the same way, so none of them asks twice', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    await handlers.stockPortfolio({});
    await handlers.stockWallets({});
    assert.deepEqual(seen.map((call) => call.userRef), ['person-7', 'person-7']);
  });
});
