/**
 * The Crossmint Agent Checkouts client, against a fixture server.
 *
 * The tests cover what actually breaks in a checkout conversation: the user
 * header on every call, the exact body shapes Crossmint accepts for a browser
 * profile, a run, a form answer and an order-intent payment, the error codes
 * that mean "ask the user" versus "try later", and a timeout that must not be
 * mistaken for a definite answer.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CrossmintCheckoutsClient,
  isFinalCheckout,
  isFormInteraction,
  isPaymentInteraction,
  type CrossmintCheckoutRun,
} from '../src/merchants/crossmint/client.ts';
import { CommerceError } from '../src/core/errors.ts';

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface Fixture {
  origin: string;
  calls: Recorded[];
  close: () => Promise<void>;
}

async function fixture(
  handler: (call: Recorded, response: import('node:http').ServerResponse) => void,
): Promise<Fixture> {
  const calls: Recorded[] = [];
  const server: Server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const call: Recorded = {
        method: request.method ?? 'GET',
        path: request.url ?? '/',
        headers: request.headers,
        body: raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown),
      };
      calls.push(call);
      handler(call, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function json(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

const KEY = 'sk_test_crossmint';
const USER = 'user_42';

describe('CrossmintCheckoutsClient', () => {
  it('creates a browser profile with the server key and the user header', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/browser-profiles') {
        json(response, 200, { id: 'bp_1' });
        return;
      }
      json(response, 404, { message: 'not found' });
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      const profile = await client.createBrowserProfile(USER, 'Primary shopping profile');
      assert.deepEqual(profile, { id: 'bp_1', label: 'Primary shopping profile' });
      assert.equal(server.calls.length, 1);
      const call = server.calls[0]!;
      assert.equal(call.headers['x-api-key'], KEY);
      assert.equal(call.headers['x-crossmint-user-id'], USER);
      assert.deepEqual(call.body, { label: 'Primary shopping profile' });
    } finally {
      await server.close();
    }
  });

  it('reports a second browser profile for the same user as a conflict', async () => {
    const server = await fixture((_call, response) => {
      json(response, 409, { message: 'A browser profile already exists for this user' });
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      await assert.rejects(
        () => client.createBrowserProfile(USER),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'conflict');
          assert.match(error.message, /already exists/);
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });

  it('lists browser profiles from any of the list envelopes', async () => {
    const server = await fixture((call, response) => {
      if (call.path === '/browser-profiles') {
        json(response, 200, { profiles: [{ id: 'bp_1', label: 'Primary' }, { label: 'no id' }] });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      assert.deepEqual(await client.listBrowserProfiles(USER), [{ id: 'bp_1', label: 'Primary' }]);
    } finally {
      await server.close();
    }
  });

  it('starts a checkout with the request, browser profile and spending cap', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/') {
        json(response, 200, { runId: 'run_abc' });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      const { runId } = await client.createCheckout(USER, {
        startUrl: 'https://shop.example.com/products/sticker-pack',
        task: 'Go to the checkout for one sticker pack, with standard delivery.',
        maxCost: { amount: '20.00', currency: 'usd' },
        profileId: 'bp_1',
      });
      assert.equal(runId, 'run_abc');
      assert.deepEqual(server.calls[0]!.body, {
        request: {
          startUrl: 'https://shop.example.com/products/sticker-pack',
          task: 'Go to the checkout for one sticker pack, with standard delivery.',
        },
        browser: { profileId: 'bp_1' },
        constraints: { maxCost: { amount: '20.00', currency: 'USD' } },
      });
    } finally {
      await server.close();
    }
  });

  it('refuses a bad product link, task, cap or currency before calling Crossmint', async () => {
    const server = await fixture((_call, response) => json(response, 500, {}));
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      const base = {
        startUrl: 'https://shop.example.com/p/1',
        task: 'Buy one',
        maxCost: { amount: '10.00', currency: 'USD' },
      };
      for (const input of [
        { ...base, startUrl: 'not a url' },
        { ...base, startUrl: 'ftp://shop.example.com/p/1' },
        { ...base, task: '   ' },
        { ...base, maxCost: { amount: '0', currency: 'USD' } },
        { ...base, maxCost: { amount: '-5.00', currency: 'USD' } },
        { ...base, maxCost: { amount: '10.00', currency: 'dollars' } },
      ]) {
        await assert.rejects(
          () => client.createCheckout(USER, input),
          (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
        );
      }
      assert.equal(server.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it('reads a checkout waiting at the payment step', async () => {
    const run: CrossmintCheckoutRun = {
      runId: 'run_abc',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_123',
        request: {
          interaction: {
            kind: 'payment',
            purpose: 'checkout_payment',
            method: 'card',
            amount: { kind: 'exact', value: '42.50', currency: 'USD' },
            merchant: { url: 'https://shop.example.com', name: 'Example Shop', countryCode: 'US' },
          },
        },
      },
    };
    const server = await fixture((call, response) => {
      if (call.method === 'GET' && call.path === '/run_abc') {
        json(response, 200, run);
        return;
      }
      json(response, 404, { message: 'no such run' });
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      const answer = await client.getCheckout(USER, 'run_abc');
      assert.equal(answer.status, 'awaiting_input');
      const interaction = answer.requiredAction?.request?.interaction;
      assert.ok(isPaymentInteraction(interaction));
      assert.equal(interaction.method, 'card');
      assert.equal(interaction.amount?.value, '42.50');
      assert.equal(isFormInteraction(interaction), false);
      assert.equal(isFinalCheckout(answer.status), false);
      assert.equal(isFinalCheckout('succeeded'), true);
      assert.equal(isFinalCheckout('blocked'), true);

      await assert.rejects(
        () => client.getCheckout(USER, 'run_missing'),
        (error: unknown) => error instanceof CommerceError && error.code === 'not_found',
      );
    } finally {
      await server.close();
    }
  });

  it('answers a form question with one input_response part', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/run_abc/messages') {
        json(response, 200, { messageId: 'msg_1', status: 'accepted' });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      const answer = await client.answerForm(USER, 'run_abc', 'req_456', { email: 'ada@example.com' });
      assert.deepEqual(answer, { messageId: 'msg_1', status: 'accepted' });
      const body = server.calls[0]!.body as { id: string; parts: unknown[] };
      assert.match(body.id, /^msg_/);
      assert.deepEqual(body.parts, [
        {
          type: 'input_response',
          requestId: 'req_456',
          action: 'submit',
          response: { kind: 'form', answers: { email: 'ada@example.com' } },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('pays the payment request with an order intent id', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/run_abc/messages') {
        json(response, 200, { messageId: 'msg_2', status: 'accepted' });
        return;
      }
      json(response, 404, {});
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      await client.payWithOrderIntent(USER, 'run_abc', 'req_123', 'a1b2c3d4-e5f6-4890-abcd-ef1234567890');
      const body = server.calls[0]!.body as { parts: unknown[] };
      assert.deepEqual(body.parts, [
        {
          type: 'input_response',
          requestId: 'req_123',
          action: 'submit',
          response: { kind: 'payment', orderIntentId: 'a1b2c3d4-e5f6-4890-abcd-ef1234567890' },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('cancels a run and accepts the 202 acknowledgement with no body', async () => {
    const server = await fixture((call, response) => {
      if (call.method === 'POST' && call.path === '/run_abc/cancel') {
        response.writeHead(202);
        response.end();
        return;
      }
      json(response, 409, { message: 'The run can no longer be cancelled' });
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      await client.cancelCheckout(USER, 'run_abc');
      assert.equal(server.calls[0]!.path, '/run_abc/cancel');
      await assert.rejects(
        () => client.cancelCheckout(USER, 'run_done'),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
      );
    } finally {
      await server.close();
    }
  });

  it('surfaces the staging-key refusal and rate limits with their own codes', async () => {
    const server = await fixture((call, response) => {
      if (call.path === '/run_staging') {
        json(response, 403, { message: 'Agent Checkouts is only available in production' });
        return;
      }
      json(response, 429, { message: 'Too many requests' });
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      await assert.rejects(
        () => client.getCheckout(USER, 'run_staging'),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'forbidden');
          assert.match(error.message, /only available in production/);
          return true;
        },
      );
      await assert.rejects(
        () => client.getCheckout(USER, 'run_busy'),
        (error: unknown) => error instanceof CommerceError && error.code === 'rate_limited',
      );
    } finally {
      await server.close();
    }
  });

  it('treats a timeout as unknown only when the call could have acted', async () => {
    const server = await fixture((_call, response) => {
      setTimeout(() => json(response, 200, { runId: 'late' }), 300);
    });
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin, timeoutMs: 50 });
      await assert.rejects(
        () => client.getCheckout(USER, 'run_slow'),
        (error: unknown) => error instanceof CommerceError && error.code === 'store_unavailable',
      );
      await assert.rejects(
        () => client.payWithOrderIntent(USER, 'run_slow', 'req_1', 'oi_1'),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
    } finally {
      await server.close();
    }
  });

  it('requires a server key and a user id', async () => {
    assert.throws(
      () => new CrossmintCheckoutsClient({ serverKey: '  ' }),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
    const server = await fixture((_call, response) => json(response, 200, {}));
    try {
      const client = new CrossmintCheckoutsClient({ serverKey: KEY, baseUrl: server.origin });
      await assert.rejects(
        () => client.getCheckout('', 'run_abc'),
        (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
      );
      assert.equal(server.calls.length, 0);
    } finally {
      await server.close();
    }
  });
});
