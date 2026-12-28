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
});
