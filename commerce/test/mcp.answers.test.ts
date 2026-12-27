/**
 * The store's own checkout questions: the MCP quote and buy tools carry the
 * person's answers through to the API, and the schemas keep them instead of
 * stripping them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CommerceClient } from '../src/sdk/client.ts';
import { createToolHandlers, schemas } from '../src/mcp/tools.ts';

const ADDRESS = { name: 'Nonso Onah', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };
const BOOKING_URL = 'crossmint:https://www.booking.com/hotel/ng/landmark-nike-lake-resort.html';
const ANSWERS = { intent: 'book a room for 2 adults, 29-30 December 2026' };

function recorder() {
  const seen: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const client = {
    async quote(itemId: string, delivery: unknown, options: Record<string, unknown>) {
      seen.push({ tool: 'quote', args: { itemId, delivery, options } });
      return {
        quote_id: 'qte_000000000000000000000001',
        merchant: 'crossmint',
        title: 'Landmark Nike Lake Resort',
        quantity: 1,
        unit_price: { amount: '120.00', currency: 'USD' },
        subtotal: { amount: '120.00', currency: 'USD' },
        fees: { delivery: { amount: '0.00', currency: 'USD' }, service: { amount: '0.00', currency: 'USD' }, other: [] },
        delivery: 'Enugu',
        total: { amount: '120.00', currency: 'USD' },
        total_is_final: true,
        payment_method: 'vaulted_card',
        mode: 'handoff',
      };
    },
    async createOrder(input: Record<string, unknown>) {
      seen.push({ tool: 'createOrder', args: input });
      return {
        order_id: 'ord_000000000000000000000001',
        status: 'awaiting_user',
        merchant: 'crossmint',
        title: 'Landmark Nike Lake Resort',
        quantity: 1,
        total: { amount: '120.00', currency: 'USD' },
        approval_required: true,
        approved: false,
        receipt: null,
        updated_at: '2026-12-27T00:00:00.000Z',
        approval_url: 'https://review.bailey.test/approve?order=x',
      };
    },
  } as unknown as CommerceClient;
  return { seen, client };
}

describe('a store checkout that asks questions', () => {
  it('keeps answers in the quote and buy schemas instead of stripping them', () => {
    const quoted = schemas.quote.inputSchema.parse({
      item_id: BOOKING_URL,
      delivery: { address: ADDRESS },
      answers: ANSWERS,
    });
    assert.deepEqual((quoted as { answers?: Record<string, string> }).answers, ANSWERS);
    const bought = schemas.buy.inputSchema.parse({
      quote_id: 'qte_000000000000000000000001',
      delivery: { address: ADDRESS },
      max_spend: { amount: '120.00', currency: 'USD' },
      idempotency_key: 'k-1',
      answers: ANSWERS,
    });
    assert.deepEqual((bought as { answers?: Record<string, string> }).answers, ANSWERS);
  });

  it('passes the answers through quote to the API', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client });
    const result = await handlers.quote({
      item_id: BOOKING_URL,
      delivery: { address: ADDRESS },
      answers: ANSWERS,
    });
    assert.notEqual(result.isError, true);
    const asked = seen.find((entry) => entry.tool === 'quote');
    assert.deepEqual((asked?.args.options as { answers?: Record<string, string> }).answers, ANSWERS);
  });

  it('passes the answers through buy when it quotes for the order', async () => {
    const { seen, client } = recorder();
    const handlers = createToolHandlers({ client, defaultUserRef: 'person-7' });
    const result = await handlers.buy({
      item_id: BOOKING_URL,
      delivery: { address: ADDRESS },
      answers: ANSWERS,
      max_spend: { amount: '120.00', currency: 'USD' },
      idempotency_key: 'k-1',
    });
    assert.notEqual(result.isError, true);
    const asked = seen.find((entry) => entry.tool === 'quote');
    assert.deepEqual((asked?.args.options as { answers?: Record<string, string> }).answers, ANSWERS);
    assert.ok(seen.find((entry) => entry.tool === 'createOrder'), 'the order was created from the quote');
  });

  it('names any store link and the answers in the tool descriptions', () => {
    assert.match(schemas.quote.description, /Booking\.com or Expedia/);
    assert.match(schemas.quote.description, /answers/);
    assert.match(schemas.buy.description, /answers/);
    assert.match(schemas.search.description, /crossmint:<url>/);
  });
});
