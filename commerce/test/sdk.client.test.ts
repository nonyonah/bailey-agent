/**
 * The SDK client keeps the extra fields an API refusal carries — a checkout's
 * questions, options and say_this — so the MCP layer can forward them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, CommerceClient } from '../src/sdk/client.ts';

describe('the SDK client', () => {
  it('keeps the extra fields of an API refusal in details', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          error: 'invalid_input',
          message: 'the checkout asked a question',
          status: 400,
          fields: ['email', 'postal_code'],
          options: ['card', 'bank'],
          question: 'Which size?',
          say_this: 'The store asked which size.',
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const client = new CommerceClient({ baseUrl: 'https://api.bailey.test', apiKey: 'k'.repeat(24), fetchImpl });
    await assert.rejects(
      () => client.quote('crossmint:https://shop.example/item', { type: 'coordinates', latitude: 6.5, longitude: 3.3 }),
      (error: Error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, 'invalid_input');
        assert.equal(error.status, 400);
        assert.deepEqual(error.details.fields, ['email', 'postal_code']);
        assert.deepEqual(error.details.options, ['card', 'bank']);
        assert.equal(error.details.question, 'Which size?');
        assert.equal(error.details.say_this, 'The store asked which size.');
        return true;
      },
    );
  });

  it('forwards user_ref on cancelOrder and placeTransfer so the server can prove the owner', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = new CommerceClient({ baseUrl: 'https://api.bailey.test', apiKey: 'k'.repeat(24), fetchImpl });
    const address = { name: 'Ada', phone: '+2348012345678', street: '12 Admiralty Way', city: 'Lekki', state: 'Lagos' };
    await client.cancelOrder('ord_000000000000000000000001', 'photon:+2348000000000');
    await client.placeTransfer('ord_000000000000000000000001', address, 'photon:+2348000000000');

    assert.equal(seen[0]?.url, 'https://api.bailey.test/v1/orders/ord_000000000000000000000001/cancel');
    assert.deepEqual(seen[0]?.body, { user_ref: 'photon:+2348000000000' });
    assert.equal(seen[1]?.url, 'https://api.bailey.test/v1/orders/ord_000000000000000000000001/place-transfer');
    assert.equal(seen[1]?.body.user_ref, 'photon:+2348000000000');
    assert.deepEqual(seen[1]?.body.address, address);

    // Every person-scoped call names the person: the server refuses one that
    // does not, so the client never sends a call without it.
    await client.payCard('ord_000000000000000000000001', 'photon:+2348000000000');
    await client.payVault('ord_000000000000000000000001', address, 'photon:+2348000000000');
    await client.placeOrder('ord_000000000000000000000001', 'photon:+2348000000000');
    assert.deepEqual(seen[2]?.body, { user_ref: 'photon:+2348000000000' });
    assert.equal(seen[3]?.body.user_ref, 'photon:+2348000000000');
    assert.equal(seen[4]?.body.user_ref, 'photon:+2348000000000');
  });
});
