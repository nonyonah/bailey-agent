/**
 * The tool handlers' side of identity: a signed-in caller is already somebody, so
 * a tool that acts for a person must not make them name themselves as well.
 *
 * This is the half of the contract the HTTP tests cannot see — they prove the
 * endpoint passes the person down, these prove each tool picks them up.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, type CommerceClient } from '../src/sdk/client.ts';
import { createToolHandlers, deliverySchema } from '../src/mcp/tools.ts';

/** A client that records what each call was asked to act for. */
function recorder(overrides: { search?: Record<string, unknown> } = {}) {
  const seen: Array<{ tool: string; userRef?: string; args?: unknown }> = [];
  const searches: Array<{ query: string; options: Record<string, unknown> }> = [];
  const client = {
    async quote(itemId: string, delivery: Record<string, unknown>, options: Record<string, unknown>) {
      seen.push({ tool: 'quote', args: { itemId, delivery, options } });
      return {
        quote_id: 'qte_000000000000000000000001', merchant: 'chowdeck', title: 'Ofada + Asun',
        quantity: 1, unit_price: { amount: '15236.95', currency: 'NGN' },
        subtotal: { amount: '15236.95', currency: 'NGN' },
        fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
        delivery: 'Lagos, Lagos', total: { amount: '15236.95', currency: 'NGN' }, total_is_final: true,
        payment_method: 'vaulted_card', mode: 'handoff',
      };
    },
    async stockWallets(userRef: string) {
      seen.push({ tool: 'stockWallets', userRef });
      return { network: 'sepolia' as const, base: { configured: true, address: `0x${'11'.repeat(20)}`, reason: null, asset: 'USDC on Base' }, solana: { configured: true, address: 'So1anaWa11etAddre55', reason: null, asset: 'USDC on Solana' }, note: '' };
    },
    async stockLimits(userRef: string) {
      seen.push({ tool: 'stockLimits', userRef });
      return {
        limits: { buy_per_usd: '2.00', buy_weekly_usd: '10.00', send_usdc: '25', shop_per_order: '50000.00', send_eth: '0.05', send_sol: '0.05', currency: 'NGN', updated_at: null },
        fields: [],
        currency: 'NGN',
        fx_rate: 1397.54,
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
    async passkeyLink(userRef: string) {
      seen.push({ tool: 'passkeyLink', userRef });
      return { url: 'https://bailey.test/passkey?u=u_x&until=1&sig=' + 'a'.repeat(40), expires_at: '2026-12-19T00:00:00.000Z', enrolled: false, enrolled_at: null, note: '' };
    },
    async vaultLink(userRef?: string) {
      seen.push({ tool: 'vaultLink', userRef: userRef ?? '' });
      return { id: 'vs_test', url: 'https://vault.agentcard.test/v?vs=test', poll_interval: 3, expires_at: '2026-12-19T00:00:00.000Z', test_mode: true, instruction: '' };
    },
    async vaultCard(userRef: string) {
      seen.push({ tool: 'vaultCard', userRef });
      return { linked: false, user_id: null };
    },
    async stockPortfolio(userRef: string) {
      seen.push({ tool: 'stockPortfolio', userRef });
      return { positions: [], total_cost: '0.00', total_value: null, unrealized_pnl: null, unrealized_pct: null, week: { spent: '0.00', limit: '10.00', remaining: '10.00' }, summary: '' };
    },
    async stockAttempts(userRef: string) {
      seen.push({ tool: 'stockAttempts', userRef });
      return { attempts: [], summary: 'No stock buys yet.' };
    },
    async stockTransfers(userRef: string) {
      seen.push({ tool: 'stockTransfers', userRef });
      return {
        transfers: [{
          id: 'xfr_1', chain: 'solana', asset: 'usdc', symbol: 'USDC', amount: '2.5', amount_units: '2500000',
          to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', network: 'sepolia', outcome: 'sent',
          tx_hash: '5'.repeat(64), explorer: `https://solscan.io/tx/${'5'.repeat(64)}?cluster=devnet`, reason: null,
          at: '2026-12-15T12:00:00.000Z',
        }],
        summary: '2026-12-15 12:00 2.5 USDC on solana',
        note: '',
      };
    },
    async search(query: string, options: Record<string, unknown> = {}) {
      seen.push({ tool: 'search', userRef: String(options.userRef ?? '') });
      searches.push({ query, options });
      return (
        overrides.search ?? {
          items: [],
          cached: false,
          merchant: options.merchant ?? 'supermart',
          city: options.city ?? null,
          query,
        }
      );
    },
    async startStoreConnection(provider: string, userRef: string) {
      seen.push({ tool: 'startStoreConnection', userRef });
      return {
        provider,
        connect_url: `https://api.chowdeck.com/authorize?response_type=code&resource=mcp&state=${'a'.repeat(24)}`,
        state: 'a'.repeat(24),
        expires_at: '2026-12-19T00:00:00.000Z',
        next_step: 'Send connect_url to the person.',
      };
    },
    async storeConnection(provider: string, userRef: string) {
      seen.push({ tool: 'storeConnection', userRef });
      return { provider, connected: false, user_ref: userRef, connection_key: 'a1b2c3d4' };
    },
    async storeSignin(merchant: 'konga' | 'jumia', input: { userRef: string; city?: string; device?: string }) {
      seen.push({ tool: 'storeSignin', userRef: input.userRef, args: input });
      return {
        merchant,
        signin_url: `https://bailey.test/signin/${merchant}/${'a'.repeat(32)}`,
        expires_at: '2026-12-19T00:00:00.000Z',
        instruction: 'Send signin_url to the person as a message of its own.',
      };
    },
    async clearCart(merchant: string, input: { vendorId: number; userRef?: string }) {
      seen.push({ tool: 'clearCart', userRef: input.userRef, args: { merchant, vendorId: input.vendorId } });
      return { merchant, cleared: 2 };
    },
    async placeOrder(orderId: string) {
      seen.push({ tool: 'placeOrder', args: orderId });
      return {
        order_id: orderId,
        status: 'placed',
        merchant_order_ref: '987654',
        next_step: 'The order is placed.',
      };
    },
    async disconnectStoreConnection(provider: string, userRef: string) {
      seen.push({ tool: 'disconnectStoreConnection', userRef });
      return { provider, disconnected: true };
    },
  };
  return { seen, searches, client: client as unknown as CommerceClient };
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

  it('refuses a user_ref that names someone other than the signed-in person', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.stockWallets({ user_ref: 'someone-else' }) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.match((text(result as never) as { message?: string }).message ?? '', /acts as the signed-in person/);
    assert.deepEqual(seen, [], 'the API is never asked to act for someone else');
    // Naming the signed-in person itself is the same call.
    await handlers.stockWallets({ user_ref: 'person-7' });
    assert.deepEqual(seen, [{ tool: 'stockWallets', userRef: 'person-7' }]);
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

  it('shows the transfers out of the wallet beside the buys, on both chains', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = text(await handlers.activity({}) as { content: Array<{ text: string }> });
    assert.deepEqual(seen.map((entry) => entry.tool), ['stockAttempts', 'stockPortfolio', 'stockTransfers']);
    const transfers = result.transfers as Array<Record<string, any>>;
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0]?.chain, 'solana');
    assert.equal(transfers[0]?.outcome, 'sent');
    assert.match(String(transfers[0]?.explorer), /solscan\.io\/tx\//);
    assert.match(String(result.next_step), /chain confirms it/i);
  });
});

/**
 * The link path over MCP: a store the person named rather than one we integrated.
 * The rules are the same as everywhere else — the person is the signed-in caller,
 * the approval link is the only thing handed back, and placing an order is not
 * paying it.
 */
describe('the store path tools', () => {
  const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

  let observed: { advanced: string[] } = { advanced: [] };

  function storeRecorder() {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async resolveStore(store: string) {
        seen.push({ tool: 'resolveStore', args: store });
        return { tier: 'browser' as const, host: 'supermart.ng', reason: 'no ucp checkout' };
      },
      async quoteStore(url: string, options: { city?: string }) {
        seen.push({ tool: 'quoteStore', args: { url, options } });
        return { store: { url, title: 'Indomie', image: '' }, price: { amount: '12200.00', currency: 'NGN' }, availability: 'in_stock' as const, source: 'json-ld' as const };
      },
      async buyAtStore(input: Record<string, unknown>) {
        seen.push({ tool: 'buyAtStore', args: input });
        return {
          store: { origin: 'https://supermart.ng' }, currency: 'NGN', idempotency_key: 'k1',
          transaction: { id: 'tx_1', step: 'approval', next_action: 'approval', approval_url: 'https://pay.example/a/1' },
          next_step: 'the vault is waiting',
        };
      },
      async checkoutStore(input: Record<string, unknown>) {
        seen.push({ tool: 'checkoutStore', args: input });
        return {
          order_id: 'ord_000000000000000000000001', status: 'awaiting_user', merchant: 'supermart.ng',
          title: 'Indomie', quantity: 1, total: { amount: '12200.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-14T00:00:00.000Z',
          approval_url: 'https://review.bailey.test/approve?order=ord_000000000000000000000001',
          checkout_url: input.url, next_step: 'approve this ceiling',
        };
      },
      async observeOrder(orderId: string) {
        seen.push({ tool: 'observeOrder', args: orderId });
        return {
          order_id: orderId,
          status: observed.advanced.length > 0 ? 'shipped' : 'awaiting_user',
          merchant_order_ref: '#1008',
          status_url: 'https://supermart.ng/orders/token123',
          observed: {
            paid: observed.advanced.length > 0,
            placed: observed.advanced.length > 0,
            shipped: observed.advanced.includes('shipped'),
            delivered: false,
            tracking: observed.advanced.includes('shipped') ? 'GIG123456789' : null,
            carrier: observed.advanced.includes('shipped') ? 'GIG' : null,
            evidence: 'Order #1008',
          },
          advanced: observed.advanced,
        };
      },
      async cancelOrder(orderId: string) {
        seen.push({ tool: 'cancelOrder', args: orderId });
        return {
          order_id: orderId, status: 'cancelled', merchant: 'supermart.ng', title: 'Indomie', quantity: 1,
          total: { amount: '12200.00', currency: 'NGN' }, approval_required: true, approved: false,
          receipt: null, updated_at: '2026-12-15T12:00:00.000Z',
        };
      },
      async quote(itemId: string, delivery: Record<string, unknown>, options: Record<string, unknown>) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return {
          quote_id: 'qte_000000000000000000000001', merchant: 'chowdeck', title: 'Ofada + Asun',
          quantity: 1, unit_price: { amount: '15236.95', currency: 'NGN' },
          subtotal: { amount: '15236.95', currency: 'NGN' },
          fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
          delivery: 'Lagos, Lagos', total: { amount: '15236.95', currency: 'NGN' }, total_is_final: true,
          payment_method: 'vaulted_card', mode: 'browser',
        };
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000002', status: 'awaiting_user', merchant: 'chowdeck',
          title: 'Ofada + Asun', quantity: 1, total: { amount: '15236.95', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-19T00:00:00.000Z',
          next_step: 'call pay-vault',
        };
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return { order_id: orderId, status: 'failed' as const, card_transaction: 'card_x' };
      },
      async payVault(orderId: string, delivery: Record<string, unknown>) {
        seen.push({ tool: 'payVault', args: { orderId, delivery } });
        return {
          order_id: orderId, status: 'awaiting_approval', authorization_id: 'coa_1',
          approval_url: 'https://vault.agentcard.sh/approve/coa_1', amount_display: '₦16,699.00',
          expires_at: '2026-12-15T12:40:00.000Z', next_step: 'send the link',
        };
      },
      async storeShipping(input: Record<string, unknown>) {
        seen.push({ tool: 'storeShipping', args: input });
        return {
          store: { origin: 'https://www.supermart.ng' }, city: 'Lekki', state: 'Lagos', reachable: true,
          methods: [{ label: 'Standard delivery 2-4 days', amount: { amount: '4499.00', currency: 'NGN' } }],
          total: { amount: '16699.00', currency: 'NGN' }, currency: 'NGN', reason: null,
          steps: ['cart_filled', 'address_filled'], note: '',
        };
      },
      async placeTransfer(orderId: string, delivery: Record<string, unknown>) {
        seen.push({ tool: 'placeTransfer', args: { orderId, delivery } });
        return {
          order_id: orderId, status: 'awaiting_payment', merchant_order_ref: '#1008', confirmed: true,
          instruction: { kind: 'transfer' as const, method: 'Bank Transfer', bank: 'GTB', accountName: 'S.E.S.LTD', accountNumber: '0153912558', amount: { units: 1_669_900, currency: 'NGN' } },
          next_step: 'hand the person the account',
        };
      },
    };
    return { client: client as unknown as CommerceClient, seen };
  }

  it('resolves and quotes a link without needing a person', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client });
    const resolved = text(await handlers.storeResolve({ store: 'supermart.ng' }));
    assert.equal(resolved.tier, 'browser');
    const quoted = text(await handlers.storeQuote({ url: 'https://supermart.ng/products/indomie' }));
    assert.deepEqual(quoted.price, { amount: '12200.00', currency: 'NGN' });
    assert.deepEqual(seen.map((entry) => entry.tool), ['resolveStore', 'quoteStore']);
  });

  it('creates a store order for the signed-in person and hands back the approval link', async () => {
    const { client, seen } = storeRecorder();
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: (link) => { delivered.push(link.url); },
    });
    const result = text(await handlers.storeCheckout({
      url: 'https://supermart.ng/products/indomie', variant_id: '45490349506857',
      price: { amount: '12200.00', currency: 'NGN' }, delivery: { address: ADDRESS }, idempotency_key: 'k1',
    }));
    assert.match(String(result.next_step), /only after they approve/i);
    assert.deepEqual(delivered, ['https://review.bailey.test/approve?order=ord_000000000000000000000001']);

    const sent = seen[0]?.args as Record<string, any>;
    assert.equal(sent.userRef, 'photon:+2348000000000');
    assert.deepEqual(sent.price, { amount: '12200.00', currency: 'NGN' });
    assert.equal(sent.delivery.street, '12 Admiralty Way');
  });

  it('refuses to create an order for nobody', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client });
    const refused = (await handlers.storeCheckout({
      url: 'https://supermart.ng/products/indomie', variant_id: '1',
      price: { amount: '12200.00', currency: 'NGN' }, delivery: { address: ADDRESS }, idempotency_key: 'k1',
    })) as { isError?: boolean };
    assert.equal(refused.isError, true);
    assert.deepEqual(seen, []);
  });

  it('refuses coordinates where a checkout has to be filled', async () => {
    const { client } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const refused = (await handlers.storeCheckout({
      url: 'https://supermart.ng/products/indomie', variant_id: '1',
      price: { amount: '12200.00', currency: 'NGN' },
      delivery: { latitude: 6.43, longitude: 3.42 }, idempotency_key: 'k1',
    })) as { isError?: boolean };
    assert.equal(refused.isError, true);
  });

  it('asks the store about delivery without ordering anything', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const read = text(await handlers.storeShipping({
      url: 'https://supermart.ng/products/indomie',
      delivery: { address: ADDRESS },
    }));
    assert.equal(read.reachable, true);
    assert.match(String(read.next_step), /nothing was ordered by asking/i);
    const sent = seen[0]?.args as Record<string, any>;
    assert.equal(sent.url, 'https://supermart.ng/products/indomie');
    assert.equal(sent.delivery.street, '12 Admiralty Way');
  });

  it('places the transfer and never claims the money moved', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const placed = text(await handlers.placeTransfer({ order_id: 'ord_000000000000000000000001', delivery: { address: ADDRESS } }));
    assert.equal(placed.merchant_order_ref, '#1008');
    assert.match(String(placed.next_step), /pay it from their own bank/i);
    assert.match(String(placed.next_step), /never moves the money/i);
    const sent = seen[0]?.args as Record<string, any>;
    assert.equal(sent.orderId, 'ord_000000000000000000000001');
  });

  it('cancels an order and never promises a refund', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const cancelled = text(await handlers.cancelOrder({ order_id: 'ord_000000000000000000000001' }));
    assert.equal(cancelled.status, 'cancelled');
    assert.match(String(cancelled.next_step), /do not promise a refund/i);
    assert.equal(seen[0]?.args, 'ord_000000000000000000000001');
  });

  it('starts a card order and hands over the vault approval, with no page of ours', async () => {
    const { client, seen } = storeRecorder();
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: async (link) => void delivered.push(link.url),
    });
    const bought = text(await handlers.buy({
      item_id: 'chowdeck:123377:1732136',
      delivery: { address: ADDRESS },
      max_spend: { amount: '16000.00', currency: 'NGN' },
      idempotency_key: 'k-card',
    }));

    assert.equal(bought.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    assert.deepEqual(delivered, ['https://vault.agentcard.sh/approve/coa_1']);
    assert.deepEqual(seen.map((entry) => entry.tool), ['quote', 'createOrder', 'payVault']);
    assert.match(String(bought.next_step), /approve with their passkey/i);
  });

  it('carries the traveler into the quote a flight buy makes', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const bought = text(await handlers.buy({
      item_id: 'opencommerce:p_flight_1@Airline',
      delivery: { address: ADDRESS },
      traveler: { name: 'Nonso Onah', date_of_birth: '1990-05-12', gender: 'm', email: 'nonso@example.com', phone: '+2348012345678' },
      max_spend: { amount: '145.76', currency: 'USD' },
      idempotency_key: 'k-flight',
    }));

    assert.equal(bought.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    const quote = seen.find((entry) => entry.tool === 'quote')?.args as { options?: Record<string, unknown> };
    assert.deepEqual(quote.options?.traveler, {
      name: 'Nonso Onah',
      dateOfBirth: '1990-05-12',
      gender: 'm',
      email: 'nonso@example.com',
      phone: '+2348012345678',
    });
  });

  it('refuses cleanly when a store is not one the card path can drive', async () => {
    const { client, seen } = storeRecorder();
    const refusing = {
      ...client,
      async payVault() {
        throw Object.assign(new Error('this order has no store page to drive'), { code: 'merchant_unsupported' });
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: refusing, defaultUserRef: 'photon:+2348000000000' });
    const result = await handlers.buy({
      item_id: 'chowdeck:123377:1732136',
      delivery: { address: ADDRESS },
      max_spend: { amount: '16000.00', currency: 'NGN' },
      idempotency_key: 'k-card-2',
    });
    const refused = text(result);

    assert.equal(result.isError, true, 'an order nothing can pay is refused, not left awaiting a person');
    assert.equal(refused.error, 'merchant_unsupported');
    assert.match(String(refused.detail), /not one the card path can drive/i);
    assert.match(String(refused.detail), /nothing was paid and nothing was ordered/i);
    assert.equal(refused.order_id, 'ord_000000000000000000000002');
    assert.ok(seen.some((entry) => entry.tool === 'cancelOrder'), 'the unpayable order is cancelled so its hold is released');
  });

  it('falls back to the store own card step when the generic one cannot drive it', async () => {
    const { client, seen } = storeRecorder();
    const driving = {
      ...client,
      async payVault() {
        throw Object.assign(new Error('this order has no store page to drive'), { code: 'merchant_unsupported' });
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return { order_id: orderId, status: 'pending' as const, card_transaction: 'card_2', approval_url: 'https://vault.agentcard.sh/approve/coa_2' };
      },
    } as unknown as typeof client;
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client: driving,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: async (link) => void delivered.push(link.url),
    });
    const bought = text(await handlers.buy({
      item_id: 'chowdeck:123377:1732136',
      delivery: { address: ADDRESS },
      max_spend: { amount: '16000.00', currency: 'NGN' },
      idempotency_key: 'k-card-3',
    }));

    assert.equal(bought.approval_url, 'https://vault.agentcard.sh/approve/coa_2');
    assert.deepEqual(delivered, ['https://vault.agentcard.sh/approve/coa_2']);
    assert.match(String(bought.next_step), /approve the store and the amount/i);
  });

  it('pays the store with the stored card and hands over the approval link', async () => {
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const paid = text(await handlers.payWithVault({ order_id: 'ord_000000000000000000000001', delivery: { address: ADDRESS } }));
    assert.equal(paid.status, 'awaiting_approval');
    assert.equal(paid.approval_url, 'https://vault.agentcard.sh/approve/coa_1');
    assert.match(String(paid.next_step), /message of its own/i);
    assert.match(String(paid.next_step), /nothing is paid before that/i);
    const sent = seen[0]?.args as Record<string, any>;
    assert.equal(sent.orderId, 'ord_000000000000000000000001');
    assert.equal(sent.delivery.street, '12 Admiralty Way');
  });

  it('hands the person the verification link when the store needs their identity verified', async () => {
    const { client } = storeRecorder();
    const verifying = {
      ...client,
      async payVault(orderId: string) {
        return {
          order_id: orderId, status: 'awaiting_verification', authorization_id: null,
          verification_url: 'https://in.sumsub.com/websdk/p/kyc_1', kyc_status: 'requires_verification',
          next_step: 'send the link',
        };
      },
    } as unknown as typeof client;
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client: verifying,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: async (link) => void delivered.push(link.url),
    });
    const bought = text(await handlers.buy({
      item_id: 'opencommerce:p_flight_1@Airline',
      delivery: { address: ADDRESS },
      max_spend: { amount: '145.76', currency: 'USD' },
      idempotency_key: 'k-kyc',
    }));
    assert.equal(bought.verification_url, 'https://in.sumsub.com/websdk/p/kyc_1');
    assert.deepEqual(delivered, ['https://in.sumsub.com/websdk/p/kyc_1']);
    assert.match(String(bought.next_step), /verify their identity/i);

    const paid = text(await handlers.payWithVault({ order_id: 'ord_000000000000000000000001', delivery: { address: ADDRESS } }));
    assert.equal(paid.verification_url, 'https://in.sumsub.com/websdk/p/kyc_1');
    assert.match(String(paid.next_step), /verify their identity/i);
    assert.match(String(paid.next_step), /card provider/i);
  });

  it('stops an opencommerce buy and explains why before anything is ordered', async () => {
    const { client, seen } = storeRecorder();
    const checking = {
      ...client,
      async quote(itemId: string, delivery: unknown, options: unknown) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return {
          quote_id: 'qte_000000000000000000000001', merchant: 'opencommerce', title: 'Lagos to Abuja',
          quantity: 1, unit_price: { amount: '145.76', currency: 'USD' },
          subtotal: { amount: '145.76', currency: 'USD' },
          fees: { delivery: { amount: '0.00', currency: 'USD' }, service: { amount: '0.00', currency: 'USD' }, other: [] },
          delivery: 'Lagos', total: { amount: '145.76', currency: 'USD' }, total_is_final: true,
          payment_method: 'vaulted_card', mode: 'handoff',
        };
      },
      async identity(userRef: string) {
        seen.push({ tool: 'identity', args: userRef });
        return {
          status: 'requires_verification',
          verification_url: 'https://in.sumsub.com/websdk/p/kyc_open',
          why: 'A flight needs the card provider to verify your identity first.',
          next_step: 'Send the verification link as a message of its own and explain why.',
        };
      },
    } as unknown as typeof client;
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client: checking,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: async (link) => void delivered.push(link.url),
    });
    const bought = text(await handlers.buy({
      item_id: 'opencommerce:p_flight_1@Airline',
      delivery: { address: ADDRESS },
      max_spend: { amount: '145.76', currency: 'USD' },
      idempotency_key: 'k-kyc-first',
    }));
    assert.equal(bought.status, 'awaiting_verification');
    assert.equal(bought.verification_url, 'https://in.sumsub.com/websdk/p/kyc_open');
    assert.match(String(bought.why), /card provider/);
    assert.deepEqual(delivered, ['https://in.sumsub.com/websdk/p/kyc_open']);
    assert.equal(seen.some((entry) => entry.tool === 'createOrder' || entry.tool === 'payVault'), false);
  });

  it('does not block an opencommerce buy when the identity check has not started', async () => {
    const { client, seen } = storeRecorder();
    const checking = {
      ...client,
      async quote(itemId: string, delivery: unknown, options: unknown) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return {
          quote_id: 'qte_000000000000000000000001', merchant: 'opencommerce', title: 'Ofada + Asun',
          quantity: 1, unit_price: { amount: '15236.95', currency: 'NGN' },
          subtotal: { amount: '15236.95', currency: 'NGN' },
          fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
          delivery: 'Lagos, Lagos', total: { amount: '15236.95', currency: 'NGN' }, total_is_final: true,
          payment_method: 'vaulted_card', mode: 'browser',
        };
      },
      async identity(userRef: string) {
        seen.push({ tool: 'identity', args: userRef });
        return { status: 'not_started', verification_url: null, why: 'why', next_step: 'explain why' };
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: checking, defaultUserRef: 'photon:+2348000000000' });
    const bought = text(await handlers.buy({
      item_id: 'opencommerce:p_1',
      delivery: { address: ADDRESS },
      max_spend: { amount: '15236.95', currency: 'NGN' },
      idempotency_key: 'k-kyc-later',
    }));
    assert.equal(bought.order_id, 'ord_000000000000000000000002');
    assert.ok(seen.some((entry) => entry.tool === 'payVault'));
  });

  it('fills a Konga cart and hands the cart link over, with no approval page of ours', async () => {
    const { client, seen } = storeRecorder();
    const konga = {
      ...client,
      async quote(itemId: string, delivery: unknown, options: unknown) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return {
          quote_id: 'qte_000000000000000000000001', merchant: 'konga', title: 'Wireless Earbuds',
          quantity: 1, unit_price: { amount: '7500.00', currency: 'NGN' },
          subtotal: { amount: '7500.00', currency: 'NGN' },
          fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
          delivery: 'Enugu', total: { amount: '7500.00', currency: 'NGN' }, total_is_final: true,
          payment_method: 'merchant_checkout', mode: 'handoff',
        };
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000003', status: 'awaiting_user', merchant: 'konga',
          title: 'Wireless Earbuds', quantity: 1, total: { amount: '7500.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-23T00:00:00.000Z',
          next_step: 'call place to fill the cart',
        };
      },
      async placeOrder(orderId: string) {
        seen.push({ tool: 'placeOrder', args: orderId });
        return {
          order_id: orderId, status: 'awaiting_payment', merchant_order_ref: 'cart_abc',
          cart_url: 'https://www.konga.com/cart',
          next_step: 'The cart is filled at Konga. Send this cart link to the person as a message of its own: they log in to Konga and pay there. Nothing is paid until they do; do not say it is paid until the order says paid.',
        };
      },
    } as unknown as typeof client;
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client: konga,
      defaultUserRef: 'photon:+2348000000000',
      deliverLink: async (link) => void delivered.push(link.url),
    });
    const bought = text(await handlers.buy({
      item_id: 'konga:earbuds',
      delivery: { address: ADDRESS },
      max_spend: { amount: '10000.00', currency: 'NGN' },
      idempotency_key: 'k-konga',
    }));
    assert.equal(bought.cart_url, 'https://www.konga.com/cart');
    assert.match(String(bought.next_step), /log in to Konga and pay there/);
    assert.deepEqual(delivered, ['https://www.konga.com/cart']);
    assert.equal(seen.some((entry) => entry.tool === 'payVault'), false);
  });

  it('reports the store refusal instead of claiming the vault card paid it', async () => {
    const { client } = storeRecorder();
    const refusing = {
      ...client,
      async payVault() {
        throw Object.assign(new Error('this order has no store page to drive'), { code: 'merchant_unsupported' });
      },
      async payCard() {
        throw new ApiError({ error: 'merchant_unsupported', message: 'Konga is paid by the person on its own page', status: 422 });
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: refusing, defaultUserRef: 'photon:+2348000000000' });
    const result = await handlers.payWithVault({ order_id: 'ord_000000000000000000000001', delivery: { address: ADDRESS } });
    assert.equal(result.isError, true);
    const refused = text(result);
    assert.equal(refused.error, 'merchant_unsupported');
    assert.equal(refused.next_step, undefined);
    assert.doesNotMatch(JSON.stringify(refused), /vault card paid the store/i);
  });

  it('accepts an international phone number for a delivery abroad', () => {
    const parsed = deliverySchema.parse({
      address: { name: 'Ada Obi', phone: '+12125550199', street: '1 Main St', city: 'New York', state: 'NY', country: 'US' },
    });
    assert.equal(parsed.address?.phone, '+12125550199');
    assert.throws(() => deliverySchema.parse({
      address: { name: 'Ada Obi', phone: '08012345678', street: '1 Main St', city: 'New York', state: 'NY', country: 'US' },
    }));
  });

  it('drives the store own card step from pay_with_vault when the generic checkout cannot', async () => {
    const { client, seen } = storeRecorder();
    const driving = {
      ...client,
      async payVault() {
        throw Object.assign(new Error('this order has no store page to drive'), { code: 'merchant_unsupported' });
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return { order_id: orderId, status: 'paying' as const };
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: driving, defaultUserRef: 'photon:+2348000000000' });
    process.env.COMMERCE_MCP_CARD_WAIT_MS = '0';
    try {
      const paid = text(await handlers.payWithVault({ order_id: 'ord_000000000000000000000001', delivery: { address: ADDRESS } }));
      assert.equal(paid.status, 'paying');
      assert.match(String(paid.next_step), /call pay_card/i);
      assert.ok(seen.some((entry) => entry.tool === 'payCard'));
    } finally {
      delete process.env.COMMERCE_MCP_CARD_WAIT_MS;
    }
  });

  it('reads the store page and passes on the waybill without overclaiming', async () => {
    observed = { advanced: ['paid', 'placed', 'shipped'] };
    const { client, seen } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const found = text(await handlers.observeOrder({ order_id: 'ord_000000000000000000000001' }));
    assert.equal(found.status, 'shipped');
    assert.deepEqual(found.advanced, ['paid', 'placed', 'shipped']);
    assert.equal((found.observed as Record<string, unknown>).tracking, 'GIG123456789');
    assert.match(String(found.next_step), /pass on any waybill verbatim/i);
    assert.equal(seen[0]?.args, 'ord_000000000000000000000001');
  });

  it('says a quiet page changed nothing, and forbids inventing a date', async () => {
    observed = { advanced: [] };
    const { client } = storeRecorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'photon:+2348000000000' });
    const found = text(await handlers.observeOrder({ order_id: 'ord_000000000000000000000001' }));
    assert.deepEqual(found.advanced, []);
    assert.match(String(found.next_step), /do not promise a delivery date/i);
  });

  it('buys at a UCP store and delivers the vault approval link', async () => {
    const { client, seen } = storeRecorder();
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client, defaultUserRef: 'photon:+2348000000000',
      deliverLink: (link) => { delivered.push(link.url); },
    });
    const bought = text(await handlers.storeBuy({
      store: 'https://supermart.ng', delivery: { address: ADDRESS }, idempotency_key: 'k1', query: 'indomie',
    }));
    assert.equal((bought.transaction as { step: string }).step, 'approval');
    assert.match(String(bought.next_step), /never approve for them/i);
    assert.deepEqual(delivered, ['https://pay.example/a/1']);
    assert.equal((seen[0]?.args as Record<string, any>).userRef, 'photon:+2348000000000');
  });
});


describe('the card vault, asked from a signed-in client', async () => {
  it('offers the link to the person it is signed in as, and carries no card data', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.vaultLink({});
    const body = text(result);
    assert.equal(seen[0]?.tool, 'vaultLink');
    assert.equal(seen[0]?.userRef, 'person-7');
    assert.equal(body.url, 'https://vault.agentcard.test/v?vs=test');
    // The link is the whole answer: no number, no expiry, no CVC.
    assert.deepEqual(Object.keys(body).sort(), ['expires_at', 'id', 'instruction', 'poll_interval', 'test_mode', 'url']);
  });

  it('reads whether a card is stored without naming one', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.vaultStatus({});
    assert.equal(seen[0]?.tool, 'vaultCard');
    assert.equal(text(result).linked, false);
  });

  it('refuses to store a card for nobody', async () => {
    const { client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = await handlers.vaultStatus({});
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(text(result).message as string, /signed-in person or an explicit user_ref/);
  });
});


describe('the passkey link, asked from a signed-in client', async () => {
  it('hands the person a link to their own ceremony', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.passkeyLink({}));
    assert.equal(seen[0]?.tool, 'passkeyLink');
    assert.equal(seen[0]?.userRef, 'person-7');
    assert.match(String(body.url), /\/passkey\?/);
    assert.equal(body.enrolled, false);
  });
});

describe('a store connection asked for over chat', async () => {
  it('starts it for the signed-in person and hands back the link they open', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.storeConnect({ store: 'chowdeck' });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.deepEqual(seen, [{ tool: 'startStoreConnection', userRef: 'person-7' }]);
    const body = text(result) as { connect_url: string; next_step: string };
    assert.match(body.connect_url, /^https:\/\/api\.chowdeck\.com\/authorize/);
    // The link is the person's to open, and the instruction must not invite a secret.
    assert.match(body.next_step, /Never ask for their password, PIN or one-time code/);
    // The connection is filed under this ref, so saying so is what stops a mismatch.
    assert.match(body.next_step, /same user_ref/);
  });

  it('refuses when there is nobody to connect for, instead of filing it under nobody', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = (await handlers.storeConnect({ store: 'chowdeck', action: 'status' })) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.match((text(result as never) as { message?: string }).message ?? '', /signed-in person/);
    assert.deepEqual(seen, [], 'nothing is asked of the API without a person');
  });

  it('says whether the connection still holds, and which key it looked under', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.storeConnect({ store: 'chowdeck', action: 'status' })) as {
      connected: boolean;
      connection_key: string;
      next_step: string;
    };
    assert.equal(body.connected, false);
    // The key is named so a refusal from a merchant call can be compared with it.
    assert.equal(body.connection_key, 'a1b2c3d4');
    assert.deepEqual(seen, [{ tool: 'storeConnection', userRef: 'person-7' }]);
    assert.match(body.next_step, /same user_ref|exact user_ref/);
  });

  it('clears a connection filed under the wrong reference', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.storeConnect({ store: 'chowdeck', action: 'disconnect' })) as {
      disconnected: boolean;
      next_step: string;
    };
    assert.equal(body.disconnected, true);
    assert.deepEqual(seen, [{ tool: 'disconnectStoreConnection', userRef: 'person-7' }]);
    assert.match(body.next_step, /call store_connect start with the same user_ref/i);
  });
});

describe('a Konga sign-in link asked for over chat', async () => {
  it('makes the link for the signed-in person and says to send it as its own message', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.storeLogin({ store: 'konga', city: 'Abuja' });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.deepEqual(seen, [{ tool: 'storeSignin', userRef: 'person-7', args: { userRef: 'person-7', city: 'Abuja' } }]);
    const body = text(result) as { signin_url: string; next_step: string };
    assert.match(body.signin_url, /\/signin\/konga\/[a-f0-9]{32}$/);
    assert.match(body.next_step, /Never ask for the password, PIN or one-time code/);
  });

  it('refuses when there is nobody to sign in for', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = (await handlers.storeLogin({ store: 'konga' })) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.deepEqual(seen, [], 'nothing is asked of the API without a person');
  });
});

describe('placing an order the store pays from the person own account', async () => {
  it('places it and tells the person to expect the PIN prompt', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.placeOrder({ order_id: 'ord_1' })) as {
      merchant_order_ref: string;
      next_step: string;
    };
    assert.equal(body.merchant_order_ref, '987654');
    assert.deepEqual(seen, [{ tool: 'placeOrder', args: 'ord_1' }]);
    // The app asks for the PIN, so the person is told before it happens.
    assert.match(body.next_step, /ask for their PIN/);
  });
});

describe('clearing a cart a store is holding', async () => {
  it('names the shop from the item and reports what it removed', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.clearCart({ merchant: 'chowdeck', item_id: 'chowdeck:160308:4603940' })) as {
      cleared: number;
      next_step: string;
    };
    assert.equal(body.cleared, 2);
    assert.deepEqual(seen, [{ tool: 'clearCart', userRef: 'person-7', args: { merchant: 'chowdeck', vendorId: 160308 } }]);
    assert.match(body.next_step, /Removed 2 lines/);
  });

  it('clears an opencommerce purchase without a vendor id', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.clearCart({ merchant: 'opencommerce' })) as { cleared: number; next_step: string };
    assert.equal(body.cleared, 2);
    assert.deepEqual(seen, [{ tool: 'clearCart', userRef: 'person-7', args: { merchant: 'opencommerce', vendorId: undefined } }]);
    assert.match(body.next_step, /open purchase was dropped/i);
  });

  it('refuses when it cannot tell which shop cart to empty', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = (await handlers.clearCart({ merchant: 'chowdeck' })) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.deepEqual(seen, []);
  });
});

describe('a quote for a connected store account', async () => {
  const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };

  it('names the person, so the store is asked as them rather than as the caller', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    await handlers.quote({
      item_id: 'chowdeck:160308:4603940',
      delivery: { address: ADDRESS },
      mode: 'handoff',
    });
    const asked = seen.find((entry) => entry.tool === 'quote') as { args: { options: { userRef?: string } } };
    // The reference the connection was filed under, not the caller's own key.
    assert.equal(asked.args.options.userRef, 'person-7');
  });

  it('refuses to quote as someone other than the signed-in person', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = (await handlers.quote({
      item_id: 'chowdeck:160308:4603940',
      delivery: { address: ADDRESS },
      user_ref: 'someone-else',
    })) as { isError?: boolean };
    assert.equal(result.isError, true);
    assert.match((text(result as never) as { message?: string }).message ?? '', /acts as the signed-in person/);
    assert.equal(seen.find((entry) => entry.tool === 'quote'), undefined, 'the store is never asked as someone else');
    // The signed-in person itself is still quoted as them.
    await handlers.quote({
      item_id: 'chowdeck:160308:4603940',
      delivery: { address: ADDRESS },
      user_ref: 'person-7',
    });
    const asked = seen.find((entry) => entry.tool === 'quote') as { args: { options: { userRef?: string } } };
    assert.equal(asked.args.options.userRef, 'person-7');
  });

  it('quotes without a person when nobody is named, instead of refusing', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = await handlers.quote({ item_id: 'chowdeck:160308:4603940', delivery: { address: ADDRESS } });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    const asked = seen.find((entry) => entry.tool === 'quote') as { args: { options: { userRef?: string } } };
    assert.equal(asked.args.options.userRef, undefined);
  });
});

describe('a search asked where the person is', async () => {
  it('passes the store and the place through, and says which store answered', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const body = text(await handlers.search({ query: 'groceries for the week', merchant: 'chowdeck', city: 'Enugu' })) as {
      merchant: string;
      city: string;
    };
    assert.equal(body.merchant, 'chowdeck');
    assert.equal(body.city, 'Enugu');
    assert.deepEqual(seen, [{ tool: 'search', userRef: 'person-7' }]);
  });

  it('leaves both alone when the caller does not know them, rather than guessing Lagos', async () => {
    const { client } = recorder();
    const handlers = createToolHandlers({ client });
    const body = text(await handlers.search({ query: 'rice' })) as { merchant: string; city: string | null };
    assert.equal(body.merchant, 'supermart');
    assert.equal(body.city, null);
  });

  it('passes the country, state, area and address through so the location is remembered', async () => {
    const { searches, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    await handlers.search({
      query: 'rice',
      city: 'Enugu',
      country: 'Nigeria',
      state: 'Enugu',
      area: 'Ogui',
      address: '9 Ogui Road, Enugu',
    });
    assert.deepEqual(searches[0]?.options, {
      category: undefined,
      limit: undefined,
      city: 'Enugu',
      country: 'Nigeria',
      state: 'Enugu',
      area: 'Ogui',
      address: '9 Ogui Road, Enugu',
      userRef: 'person-7',
    });
  });

  it('answers a slow search as timed out instead of hanging the tool call', async () => {
    const { client } = recorder();
    const slow = {
      ...client,
      search: () => new Promise(() => undefined),
    } as unknown as typeof client;
    process.env.COMMERCE_MCP_SEARCH_TIMEOUT_MS = '0.05';
    try {
      const handlers = createToolHandlers({ client: slow });
      const result = await handlers.search({ query: 'rice', city: 'Enugu' });
      assert.equal((result as { isError?: boolean }).isError, undefined);
      const body = text(result) as { timed_out: boolean; items: unknown[]; sources: Array<Record<string, unknown>>; next_step: string };
      assert.equal(body.timed_out, true);
      assert.deepEqual(body.items, []);
      assert.deepEqual(body.sources, [{ merchant: 'shelves', count: 0, failed: true, timed_out: true }]);
      assert.match(body.next_step, /try the search again/i);
    } finally {
      delete process.env.COMMERCE_MCP_SEARCH_TIMEOUT_MS;
    }
  });

  it('passes a pending quote through with its run_id and next step', async () => {
    const { client, seen } = recorder();
    const pending = {
      ...client,
      async quote(itemId: string, delivery: Record<string, unknown>, options: Record<string, unknown>) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return { pending: true, run_id: 'run_1', status: 'running', next_step: 'Call quote again with the same item and delivery (or pass run_id) to continue reading the same checkout.' };
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: pending, defaultUserRef: 'person-7' });
    const result = await handlers.quote({
      item_id: 'crossmint:https://shop.example.com/products/sticker-pack',
      delivery: { address: { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' } },
      run_id: 'run_1',
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    const body = text(result) as { pending: boolean; run_id: string; status: string; next_step: string };
    assert.equal(body.pending, true);
    assert.equal(body.run_id, 'run_1');
    assert.equal(body.status, 'running');
    assert.match(body.next_step, /quote again/i);
    const sent = seen[0]?.args as { options: Record<string, unknown> };
    assert.equal(sent.options.runId, 'run_1');
  });

  it('passes a pending buy quote through without creating an order', async () => {
    const { client, seen } = recorder();
    const pending = {
      ...client,
      async quote(itemId: string, delivery: Record<string, unknown>, options: Record<string, unknown>) {
        seen.push({ tool: 'quote', args: { itemId, delivery, options } });
        return { pending: true, run_id: 'run_2', status: 'queued', next_step: 'Call buy again with the same item and delivery (or quote again with run_id) to continue; nothing was ordered.' };
      },
    } as unknown as typeof client;
    const handlers = createToolHandlers({ client: pending, defaultUserRef: 'person-7' });
    const result = await handlers.buy({
      item_id: 'crossmint:https://shop.example.com/products/sticker-pack',
      delivery: { address: { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' } },
      max_spend: { amount: '50.00', currency: 'USD' },
      idempotency_key: 'k-pending',
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    const body = text(result) as { pending: boolean; run_id: string; status: string; next_step: string };
    assert.equal(body.pending, true);
    assert.equal(body.run_id, 'run_2');
    assert.equal(body.status, 'queued');
    assert.equal(seen.some((entry) => entry.tool === 'createOrder'), false);
  });

  it('returns the location question when search says a location is required', async () => {
    const { client } = recorder({
      search: {
        items: [],
        cached: false,
        location_required: true,
        missing: ['location'],
        ask: 'Where are you located (city and country, plus street/area if you want local delivery)?',
        next_step: 'Ask the person where they are located, then search again with their answer.',
      },
    });
    const handlers = createToolHandlers({ client });
    const result = await handlers.search({ query: 'rice' });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    const body = text(result) as { location_required: boolean; missing: string[]; ask: string; next_step: string };
    assert.equal(body.location_required, true);
    assert.deepEqual(body.missing, ['location']);
    assert.match(body.ask, /Where are you located/);
    assert.match(body.next_step, /Ask the person/);
  });
});

describe('repeat buys granted by the person', async () => {
  const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };
  const grant = {
    grant_id: 'rgr_000000000000000000000001',
    status: 'pending_approval' as const,
    merchant: 'opencommerce',
    item_id: 'opencommerce:p_1@Amazon',
    title: 'Rice 5kg',
    quantity: 1,
    max_per_order: { amount: '25000.00', currency: 'NGN' },
    max_runs: 3,
    runs_used: 0,
    runs_left: 3,
    expires_at: '2027-01-21T00:00:00.000Z',
    approved_at: null,
    summary: 'Repeat buys of Rice 5kg at opencommerce: up to 25000.00 NGN per order, 3 orders, until 2027-01-21.',
    approval_url: 'https://bailey.test/approve?grant=rgr_000000000000000000000001&u=u_x&until=1&sig=' + 'a'.repeat(40),
    terms: {},
    terms_hash: 'h',
    link_expires_at: '2026-12-23T00:00:00.000Z',
    next_step: '',
  };

  it('asks for a grant and hands the person the passkey link, never approving it itself', async () => {
    const seen: string[] = [];
    const client = {
      async requestRepeatGrant(input: Record<string, unknown>) {
        seen.push(`request:${String(input.userRef)}:${String(input.itemId)}`);
        return grant;
      },
      async repeatGrants(userRef: string) {
        seen.push(`list:${userRef}`);
        return { grants: [grant], note: '' };
      },
      async revokeRepeatGrant(grantId: string, userRef: string) {
        seen.push(`revoke:${grantId}:${userRef}`);
        return { ...grant, status: 'revoked' as const, revoked: true, next_step: '' };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });

    const asked = text(await handlers.repeatGrant({
      action: 'request',
      merchant: 'opencommerce',
      item_id: 'opencommerce:p_1@Amazon',
      title: 'Rice 5kg',
      max_per_order: { amount: '25000.00', currency: 'NGN' },
    }));
    assert.equal(asked.status, 'pending_approval');
    assert.match(String(asked.approval_url), /\/approve\?grant=rgr_/);
    assert.match(String(asked.next_step), /passkey/);
    assert.match(String(asked.next_step), /cannot approve it/);
    assert.match(String(asked.next_step), /no one else can grant it/);

    const listed = text(await handlers.repeatGrant({ action: 'list' })) as { grants: unknown[]; next_step?: string };
    assert.equal(listed.grants.length, 1);
    assert.match(String(listed.next_step), /approved it with their passkey/);

    const revoked = text(await handlers.repeatGrant({ action: 'revoke', grant_id: grant.grant_id }));
    assert.equal(revoked.status, 'revoked');
    assert.deepEqual(seen, ['request:person-9:opencommerce:p_1@Amazon', 'list:person-9', `revoke:${grant.grant_id}:person-9`]);
  });

  it('passes the grant into a repeat buy, and places it without an approval link', async () => {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async quote() {
        return {
          quote_id: 'qte_000000000000000000000001', merchant: 'opencommerce', title: 'Rice 5kg',
          quantity: 1, unit_price: { amount: '12000.00', currency: 'NGN' },
          subtotal: { amount: '12000.00', currency: 'NGN' },
          fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
          delivery: 'Lekki, Lagos', total: { amount: '12000.00', currency: 'NGN' }, total_is_final: true,
          payment_method: 'merchant_checkout', mode: 'handoff',
        };
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000002', status: 'awaiting_user', merchant: 'opencommerce',
          title: 'Rice 5kg', quantity: 1, total: { amount: '12000.00', currency: 'NGN' },
          approval_required: false, approved: true, receipt: null, updated_at: '2026-12-22T00:00:00.000Z',
          repeat_grant: { ...grant, status: 'active' as const, runs_used: 1, runs_left: 2 },
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });
    const bought = text(await handlers.buy({
      item_id: 'opencommerce:p_1@Amazon',
      delivery: { address: ADDRESS },
      max_spend: { amount: '12000.00', currency: 'NGN' },
      idempotency_key: 'k-grant-1',
      repeat_grant_id: grant.grant_id,
    })) as { approval_url?: string; repeat_grant?: { runs_left: number }; next_step?: string };
    assert.equal(bought.approval_url, undefined);
    assert.equal(bought.repeat_grant?.runs_left, 2);
    assert.match(String(bought.next_step), /repeat grant covers this order/i);
    assert.match(String(bought.next_step), /place_order/);
    const created = seen.find((entry) => entry.tool === 'createOrder')?.args as Record<string, unknown>;
    assert.equal(created.repeatGrantId, grant.grant_id);
  });

  it('buys a cinema from its quote_id and pays the cinema payment page with the vault card', async () => {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async quote() {
        seen.push({ tool: 'quote', args: null });
        throw new Error('buy with a quote_id must not quote again');
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000004', status: 'awaiting_user', merchant: 'cinema',
          title: 'Viva Enugu. The Angry Birds Movie 3.', quantity: 2,
          total: { amount: '20000.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-25T00:00:00.000Z',
          payment_method: 'card',
          next_step: 'No approval page is opened for this cinema. Call POST /v1/orders/:id/pay-card.',
        };
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return { order_id: orderId, status: 'paying' as const };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });
    const bought = text(await handlers.buy({
      quote_id: 'qte_000000000000000000000009',
      delivery: { address: ADDRESS },
      max_spend: { amount: '20000.00', currency: 'NGN' },
      idempotency_key: 'k-cinema-card',
    })) as { approval_url?: string; status?: string; next_step?: string };
    assert.equal(bought.approval_url, undefined);
    assert.equal(bought.status, 'paying');
    assert.match(String(bought.next_step), /pay_card/);
    const created = seen.find((entry) => entry.tool === 'createOrder')?.args as Record<string, unknown>;
    assert.equal(created.quoteId, 'qte_000000000000000000000009');
    assert.equal(created.mode, undefined, 'a saved quote keeps its own mode');
    assert.equal(seen.some((entry) => entry.tool === 'quote'), false);
    assert.equal(seen.some((entry) => entry.tool === 'payCard'), true);
  });

  it('buys a cinema from its quote_id and hands the person the cinema payment page when the vault has no approval gate', async () => {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async quote() {
        throw new Error('buy with a quote_id must not quote again');
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000006', status: 'awaiting_user', merchant: 'cinema',
          title: 'Viva Enugu. The Angry Birds Movie 3.', quantity: 2,
          total: { amount: '20000.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-25T00:00:00.000Z',
          payment_method: 'card',
          next_step: 'No approval page is opened for this cinema: call POST /v1/orders/:id/pay-card to create the booking and get the cinema\'s payment page link.',
        };
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return {
          order_id: orderId, status: 'pending' as const,
          approval_url: 'https://checkout.nomba.com/pay/abc12345',
          merchant_order_ref: 'bk_1',
          next_step: 'Send this payment page link to the person as a message of its own. They confirm and pay there by card or bank transfer; nothing is paid until they do. Do not say it is paid until the order says paid.',
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client,
      defaultUserRef: 'person-9',
      deliverLink: (link) => { delivered.push(link.url); },
    });
    const bought = text(await handlers.buy({
      quote_id: 'qte_000000000000000000000011',
      delivery: { address: ADDRESS },
      max_spend: { amount: '20000.00', currency: 'NGN' },
      idempotency_key: 'k-cinema-card-approval',
    })) as { approval_url?: string; next_step?: string };
    assert.equal(bought.approval_url, 'https://checkout.nomba.com/pay/abc12345');
    assert.match(String(bought.next_step), /Send this payment page link to the person/);
    assert.deepEqual(delivered, ['https://checkout.nomba.com/pay/abc12345']);
    assert.equal(seen.some((entry) => entry.tool === 'payCard'), true);
  });

  it('buys a Genesis cinema and hands the person payment_url, not an approval link', async () => {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async quote() {
        throw new Error('buy with a quote_id must not quote again');
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000007', status: 'awaiting_user', merchant: 'cinema',
          title: 'Genesis Ibom Tropicana. AVENGERS: DOOMSDAY.', quantity: 1,
          total: { amount: '8200.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-25T00:00:00.000Z',
          payment_method: 'card',
        };
      },
      async payCard(orderId: string) {
        seen.push({ tool: 'payCard', args: orderId });
        return {
          order_id: orderId, status: 'pending' as const,
          payment_url: 'https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=abc12345&nodecorators=true&',
          merchant_order_ref: 'abc12345',
          next_step: 'Send payment_url to the person as a message of its own: they pay on Genesis’s own payment page by card. Nothing is paid until they do; do not say it is paid until the order says paid.',
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const delivered: string[] = [];
    const handlers = createToolHandlers({
      client,
      defaultUserRef: 'person-9',
      deliverLink: (link) => { delivered.push(link.url); },
    });
    const bought = text(await handlers.buy({
      quote_id: 'qte_000000000000000000000012',
      delivery: { address: ADDRESS },
      max_spend: { amount: '8500.00', currency: 'NGN' },
      idempotency_key: 'k-genesis-card-handoff',
    })) as { approval_url?: string; payment_url?: string; next_step?: string };
    assert.equal(bought.payment_url, 'https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=abc12345&nodecorators=true&');
    assert.equal(bought.approval_url, undefined);
    assert.match(String(bought.next_step), /pay on Genesis’s own payment page by card/);
    assert.deepEqual(delivered, ['https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=abc12345&nodecorators=true&']);
    assert.equal(seen.some((entry) => entry.tool === 'payCard'), true);
  });

  it('buys a cinema from its quote_id and hands back the bank account for a transfer', async () => {
    const seen: Array<{ tool: string; args: unknown }> = [];
    const client = {
      async quote() {
        throw new Error('buy with a quote_id must not quote again');
      },
      async createOrder(input: Record<string, unknown>) {
        seen.push({ tool: 'createOrder', args: input });
        return {
          order_id: 'ord_000000000000000000000005', status: 'awaiting_user', merchant: 'cinema',
          title: 'Viva Enugu. The Angry Birds Movie 3.', quantity: 2,
          total: { amount: '20000.00', currency: 'NGN' },
          approval_required: true, approved: false, receipt: null, updated_at: '2026-12-25T00:00:00.000Z',
          payment_method: 'account',
          next_step: 'No approval page is opened for this cinema. Call POST /v1/orders/:id/place-transfer.',
        };
      },
      async placeTransfer(orderId: string, delivery: unknown) {
        seen.push({ tool: 'placeTransfer', args: { orderId, delivery } });
        return {
          order_id: orderId, status: 'awaiting_payment', merchant_order_ref: 'bk_1',
          status_url: 'https://checkout.nomba.com/pay/abc12345', confirmed: false,
          instruction: {
            kind: 'transfer' as const, method: 'Bank transfer', bank: 'Nombank MFB',
            accountName: 'VIVA CINEMAS LTD', accountNumber: '7311061265',
            amount: { units: 2000000, currency: 'NGN' },
          },
          next_step: 'Hand the person the bank, the account name, the account number and the amount.',
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });
    const bought = text(await handlers.buy({
      quote_id: 'qte_000000000000000000000010',
      delivery: { address: ADDRESS },
      max_spend: { amount: '20000.00', currency: 'NGN' },
      idempotency_key: 'k-cinema-account',
    })) as { approval_url?: string; instruction?: { accountNumber: string; bank: string }; next_step?: string };
    assert.equal(bought.approval_url, undefined);
    assert.equal(bought.instruction?.accountNumber, '7311061265');
    assert.equal(bought.instruction?.bank, 'Nombank MFB');
    assert.match(String(bought.next_step), /Never send the payment page link/);
    assert.equal(seen.some((entry) => entry.tool === 'placeTransfer'), true);
  });
});

describe('paying a Crossmint store order through the vault', () => {
  it('routes a pay_card on a Crossmint order to pay_with_vault instead of dead-ending', async () => {
    const seen: string[] = [];
    const client = {
      async payCard(orderId: string) {
        seen.push(`card:${orderId}`);
        throw new ApiError({
          error: 'merchant_unsupported',
          message: 'crossmint takes the vault card through the store’s own checkout: call POST /v1/orders/:id/pay-vault (the pay_with_vault tool) for this order, not pay_card.',
          status: 422,
          next_action: 'pay_with_vault',
          order_id: orderId,
        });
      },
      async payVault(orderId: string, delivery: unknown, userRef: string) {
        seen.push(`vault:${orderId}:${delivery === undefined ? 'no-address' : 'address'}:${userRef}`);
        return {
          order_id: orderId,
          status: 'awaiting_input',
          authorization_id: null,
          fields: [{ key: 'postal', label: 'Postal code', required: true }],
          missing_fields: ['postal'],
          next_step: 'The store’s checkout asks for postal before it can be paid. Ask the person for those details, quote the same link again with them in answers { "postal": "..." }, then call POST /v1/orders/:id/pay-vault again with this same order id. Nothing was ordered and the order is still open; do not start a new order.',
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });
    const paid = text(await handlers.payCard({ order_id: 'ord_000000000000000000000010' })) as Record<string, unknown>;
    assert.equal(paid.status, 'awaiting_input');
    assert.deepEqual(paid.missing_fields, ['postal']);
    assert.match(String(paid.next_step), /quote the same link again/);
    assert.deepEqual(seen, ['card:ord_000000000000000000000010', 'vault:ord_000000000000000000000010:no-address:person-9']);
  });

  it('answers awaiting_input from pay_with_vault with the fields and the quote-again step', async () => {
    const client = {
      async payVault() {
        return {
          order_id: 'ord_000000000000000000000011',
          status: 'awaiting_input',
          authorization_id: null,
          fields: [{ key: 'postal', label: 'Postal code', required: true }],
          missing_fields: ['postal'],
          next_step: 'The store’s checkout asks for postal before it can be paid. Ask the person for those details, quote the same link again with them in answers { "postal": "..." }, then call POST /v1/orders/:id/pay-vault again with this same order id.',
        };
      },
    } as unknown as Parameters<typeof createToolHandlers>[0]['client'];
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-9' });
    const address = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };
    const paid = text(await handlers.payWithVault({
      order_id: 'ord_000000000000000000000011',
      delivery: { address },
    })) as Record<string, unknown>;
    assert.equal(paid.status, 'awaiting_input');
    assert.deepEqual(paid.missing_fields, ['postal']);
    assert.match(String(paid.next_step), /quote the same link again/);
  });
});
