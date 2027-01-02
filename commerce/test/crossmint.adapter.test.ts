/**
 * The Crossmint Agent Checkouts adapter, against a fixture server.
 *
 * The fixture plays Crossmint: it records the checkout run we start, answers
 * with the questions and the payment request a real run would ask, and moves
 * to the receipt once the payment request is answered with an order intent.
 * The tests cover the parts that break: the task and cap we send, answering
 * the store's questions from what the person said, the quote built from the
 * payment request, the order intent the vault creates, and every way a run
 * can stop.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CrossmintAdapter,
  checkoutTask,
  crossmintItemId,
  isCinemaUrl,
  parseCrossmintItemId,
  planForm,
} from '../src/merchants/crossmint/adapter.ts';
import type { CrossmintCheckoutRun } from '../src/merchants/crossmint/client.ts';
import { CrossmintCheckoutsClient } from '../src/merchants/crossmint/client.ts';
import { mintCardConsent } from '../src/core/consent.ts';
import { CommerceError } from '../src/core/errors.ts';
import { moneyFromUnits } from '../src/core/money.ts';
import type { MerchantContext, QuoteRequest, StartOrderRequest } from '../src/core/merchant.ts';

const context: MerchantContext = { userId: 'user_hash_abc', city: 'Enugu', device: 'desktop' };

const address = {
  name: 'Ada Obi',
  phone: '+2348012345678',
  street: '12 Ogui Road',
  city: 'Enugu',
  state: 'Enugu',
  postalCode: '400001',
  country: 'NG',
  email: 'ada@example.com',
};

const quoteRequest = (overrides: Partial<QuoteRequest> = {}): QuoteRequest => ({
  itemId: crossmintItemId('https://shop.example.com/products/sticker-pack'),
  quantity: 1,
  delivery: { type: 'address', address },
  mode: 'handoff',
  ...overrides,
});

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

interface Script {
  run: CrossmintCheckoutRun;
  /** What the run becomes after a message is accepted. */
  onMessage?: (body: { parts: Array<{ type: string; response?: { kind?: string; orderIntentId?: string; answers?: Record<string, unknown> } }> }) => CrossmintCheckoutRun | null;
  profileStatus?: number;
  /** Hold the response to a payment answer past the client timeout, to exercise an ambiguous submit. */
  delayPaymentMs?: number;
}

async function fixture(script: Script): Promise<{ origin: string; calls: Recorded[]; close: () => Promise<void>; script: Script; runs: Map<string, CrossmintCheckoutRun> }> {
  const calls: Recorded[] = [];
  const runs = new Map<string, CrossmintCheckoutRun>();
  let created = 0;
  const server: Server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const body = raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown);
      const path = request.url ?? '/';
      calls.push({ method: request.method ?? 'GET', path, body });
      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      if (request.method === 'POST' && path === '/browser-profiles') {
        if (script.profileStatus === 409) {
          json(409, { message: 'A browser profile already exists for this user' });
          return;
        }
        json(200, { id: 'bp_1' });
        return;
      }
      if (request.method === 'GET' && path === '/browser-profiles') {
        json(200, { profiles: [{ id: 'bp_existing' }] });
        return;
      }
      if (request.method === 'POST' && path === '/') {
        created += 1;
        const runId = `run_${created}`;
        runs.set(runId, { ...script.run, runId });
        json(200, { runId });
        return;
      }
      const match = /^\/(run_\d+)(\/messages|\/cancel)?$/.exec(path);
      if (match) {
        const runId = match[1] as string;
        const current = runs.get(runId);
        if (!current) {
          json(404, { message: 'not found' });
          return;
        }
        if (request.method === 'GET' && !match[2]) {
          json(200, current);
          return;
        }
        if (request.method === 'POST' && match[2] === '/messages') {
          const parts = (body as { parts?: Array<{ response?: { kind?: string } }> })?.parts ?? [];
          const isPayment = parts.some((part) => part.response?.kind === 'payment');
          const answer = (): void => {
            const next = script.onMessage?.(body as never);
            if (next) runs.set(runId, { ...next, runId });
            json(200, { messageId: 'msg_1', status: 'accepted' });
          };
          if (isPayment && script.delayPaymentMs) setTimeout(answer, script.delayPaymentMs);
          else answer();
          return;
        }
        if (request.method === 'POST' && match[2] === '/cancel') {
          runs.set(runId, { ...current, status: 'cancelled' });
          response.writeHead(202);
          response.end();
          return;
        }
      }
      json(404, { message: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    script,
    runs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function paymentRun(overrides: Partial<CrossmintCheckoutRun> = {}): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'awaiting_input',
    requiredAction: {
      requestId: 'req_pay',
      request: {
        interaction: {
          kind: 'payment',
          purpose: 'checkout_payment',
          method: 'card',
          amount: {
            kind: 'exact',
            value: '42.50',
            currency: 'USD',
            breakdown: [
              { kind: 'item', label: 'Canvas tote / Natural', quantity: '1', amount: '34.00' },
              { kind: 'shipping', label: 'Standard', amount: '5.99' },
              { kind: 'tax', label: 'Sales tax', amount: '2.51' },
            ],
          },
          merchant: { url: 'https://shop.example.com', name: 'Example Shop', countryCode: 'US' },
        },
      },
    },
    ...overrides,
  };
}

function repricedPaymentRun(requestId: string, value: string): CrossmintCheckoutRun {
  const base = paymentRun();
  const action = base.requiredAction as { requestId: string; request: { interaction: Record<string, unknown> } };
  return {
    ...base,
    requiredAction: {
      requestId,
      request: {
        interaction: { ...action.request.interaction, amount: { kind: 'exact', value, currency: 'USD', breakdown: [] } },
      },
    },
  } as unknown as CrossmintCheckoutRun;
}

function succeededRun(overrides: Partial<CrossmintCheckoutRun> = {}): CrossmintCheckoutRun {
  return {
    runId: 'run_1',
    status: 'succeeded',
    result: {
      summary: 'Ordered one canvas tote from Example Shop.',
      purchase: {
        kind: 'receipt_captured',
        receipt: { total: { amount: '42.50', currency: 'USD' }, merchantOrderId: 'EX-1001' },
      },
    },
    ...overrides,
  };
}

function adapterFor(origin: string, vault: { prepare: (purchase: unknown, maxSpend: unknown, key: string) => Promise<{ transactionId: string; nextAction: string }>; enabled: boolean }) {
  return new CrossmintAdapter({
    client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: origin }),
    vault: vault as never,
    pollMs: 5,
    waitMs: 2_000,
    now: () => 1_800_000_000_000,
  });
}

const readyVault = (calls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = []) => ({
  id: 'crossmint',
  enabled: true,
  prepare: async (purchase: unknown, maxSpend: unknown, key: string) => {
    calls.push({ purchase, maxSpend, key });
    return { transactionId: 'oi_1', nextAction: 'payment_ready' };
  },
});

/** A signed consent for one exact order total, the way the API mints one. */
const consentFor = (orderId: string, total: ReturnType<typeof moneyFromUnits>) =>
  mintCardConsent({
    secret: 'c'.repeat(40),
    order: { id: orderId, termsHash: 'h'.repeat(43), userRefHash: 'user_hash_abc', total, approval: { challengeId: 'passkey_1', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) } },
  })!;

describe('Crossmint item ids and task', () => {
  it('carries the product link as the item id', () => {
    const id = crossmintItemId('https://shop.example.com/products/sticker-pack?ref=1');
    assert.equal(id, 'crossmint:https://shop.example.com/products/sticker-pack?ref=1');
    assert.deepEqual(parseCrossmintItemId(id), { url: 'https://shop.example.com/products/sticker-pack?ref=1' });
    assert.throws(
      () => crossmintItemId('not a link'),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
    assert.throws(
      () => crossmintItemId('ftp://shop.example.com/p/1'),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
    assert.throws(
      () => parseCrossmintItemId('jumia:123'),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input',
    );
  });

  it('writes a task with the quantity, the address and the card', () => {
    const task = checkoutTask(2, {
      name: 'Ada Obi',
      email: 'ada@example.com',
      phone: '+2348012345678',
      street: '12 Ogui Road',
      city: 'Enugu',
      state: 'Enugu',
      postalCode: '400001',
      country: 'NG',
      answers: {},
    });
    assert.match(task, /Go to the checkout for 2 of this product/);
    assert.match(task, /Ship to: Ada Obi, 12 Ogui Road, Enugu, Enugu, 400001, NG\./);
    assert.match(task, /Email: ada@example\.com\./);
    assert.match(task, /Phone: \+2348012345678\./);
    assert.match(task, /Pay by card\./);
  });

  it('books cinema tickets with a showing task, not a shipping task', () => {
    const task = checkoutTask(2, {
      name: 'Ada Obi',
      email: 'ada@example.com',
      phone: '+2348012345678',
      answers: {},
    }, {
      film: 'THE FOUR',
      date: '2026-12-27',
      time: '14:00',
      tickets: 2,
      ticketType: 'BLOCKBUSTER X',
    });
    assert.match(task, /Book 2 tickets for the film "THE FOUR" at the showing on 2026-12-27 at 14:00\./);
    assert.match(task, /Choose 2 of the "BLOCKBUSTER X" ticket\./);
    assert.match(task, /Guest details: Ada Obi, ada@example\.com, \+2348012345678\./);
    assert.match(task, /Pay by card\./);
    assert.doesNotMatch(task, /Ship to|standard delivery/);
    // The showing's own ticket count wins over a default quantity of one.
    const mismatch = checkoutTask(1, { name: 'Ada Obi', email: 'ada@example.com', phone: '+2348012345678', answers: {} }, {
      film: 'THE FOUR',
      date: '2026-12-27',
      time: '14:00',
      tickets: 2,
      ticketType: 'Non Member',
    });
    assert.match(mismatch, /Book 2 tickets for the film "THE FOUR"/);
    assert.match(mismatch, /Choose 2 of the "Non Member" ticket\./);
    assert.equal(isCinemaUrl('https://genesiscinemas.com/lekki-purple/booknow/16442'), true);
    assert.equal(isCinemaUrl('https://web.vivacinemas.com/showtimes'), true);
    assert.equal(isCinemaUrl('https://shop.example.com/products/1'), false);
  });
});

describe('Crossmint form planning', () => {
  const details = {
    name: 'Ada Obi',
    email: 'ada@example.com',
    phone: '+2348012345678',
    street: '12 Ogui Road',
    city: 'Enugu',
    state: 'Enugu',
    postalCode: '400001',
    country: 'NG',
    answers: { size: 'M' },
  };

  it('answers the standard fields from what the person said', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          { key: 'email', label: 'Email', required: true, input: { kind: 'text', autoComplete: 'email' } },
          { key: 'phone', label: 'Phone', required: true, input: { kind: 'text', autoComplete: 'tel' } },
          { key: 'full_name', label: 'Full name', required: true, input: { kind: 'text' } },
          { key: 'street', label: 'Street address', required: true, input: { kind: 'text' } },
          { key: 'city', label: 'City', required: true, input: { kind: 'text' } },
          { key: 'postal', label: 'Postal code', required: true, input: { kind: 'text' } },
          { key: 'size', label: 'Size', required: true, selection: { kind: 'one', options: [{ value: 'S' }, { value: 'M' }, { value: 'L' }] } },
        ],
      },
      details,
    );
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.answers, {
      email: 'ada@example.com',
      phone: '+2348012345678',
      full_name: 'Ada Obi',
      street: '12 Ogui Road',
      city: 'Enugu',
      postal: '400001',
      size: 'M',
    });
  });

  it('reads a live choice field whose options sit inside input, and maps a label to its value', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          {
            key: 'color',
            label: 'Color',
            required: true,
            handling: 'standard',
            input: {
              kind: 'choice',
              selection: { kind: 'one' },
              options: [
                { value: 'gid://shopify/Product/1', label: 'Dark Grey (Light Grey Sole) — $110', disabled: false, selected: false, placeholder: false },
                { value: 'gid://shopify/Product/2', label: 'Dark Navy (Blizzard Sole) — $110', disabled: false, selected: false, placeholder: false },
              ],
            },
          },
        ],
      },
      { ...details, answers: { color: 'Dark Navy (Blizzard Sole) — $110' } },
    );
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.answers, { color: 'gid://shopify/Product/2' });

    const unknown = planForm(
      {
        kind: 'form',
        fields: [
          {
            key: 'color',
            label: 'Color',
            required: true,
            input: { kind: 'choice', selection: { kind: 'one' }, options: [{ value: 'a', label: 'Alpha' }] },
          },
        ],
      },
      { ...details, answers: { color: 'Purple' } },
    );
    assert.deepEqual(unknown.missing.map((field) => field.key), ['color']);
  });

  it('does not pick a variant when a label prefix matches more than one option', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          {
            key: 'size',
            label: 'Size',
            required: true,
            input: {
              kind: 'choice',
              selection: { kind: 'one' },
              options: [
                { value: 'gid://1', label: '10 (Regular)' },
                { value: 'gid://2', label: '10 (Wide)' },
              ],
            },
          },
        ],
      },
      { ...details, answers: { size: '10' } },
    );
    assert.deepEqual(plan.missing.map((field) => field.key), ['size']);
    assert.deepEqual(plan.answers, {});
  });

  it('answers the same detail whichever key the person or the store used for it', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          { key: 'billing.first_name', label: 'First name', required: true, input: { kind: 'text' } },
          { key: 'billing.last_name', label: 'Last name', required: true, input: { kind: 'text' } },
          { key: 'postal', label: 'Postal code', required: true, input: { kind: 'text' } },
          { key: 'billing.postal_code', label: 'Postal code', required: true, input: { kind: 'text' } },
          { key: 'zip', label: 'ZIP', required: true, input: { kind: 'text' } },
        ],
      },
      { ...details, postalCode: undefined, answers: { first: 'Ada', last: 'Obi', zip: '10001' } },
    );
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.answers, {
      'billing.first_name': 'Ada',
      'billing.last_name': 'Obi',
      postal: '10001',
      'billing.postal_code': '10001',
      zip: '10001',
    });
  });

  it('treats a secret-named field as protected even when the store did not flag it', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          { key: 'card_number', label: 'Card number', required: true, input: { kind: 'text' } },
          { key: 'cvv', label: 'CVV', required: true, input: { kind: 'text' } },
          { key: 'password', label: 'Account password', required: true, input: { kind: 'text' } },
          { key: 'otp', label: 'One-time code', required: true, input: { kind: 'text' } },
          { key: 'gift_note', label: 'Gift note', required: true, input: { kind: 'text' } },
        ],
      },
      { ...details, answers: { cvv: '123', password: 'hunter2', gift_note: 'Happy birthday' } },
    );
    assert.deepEqual(plan.protectedFields.map((field) => field.key), ['card_number', 'cvv', 'password', 'otp']);
    assert.deepEqual(plan.missing, [], 'no secret is ever asked for in chat');
    assert.deepEqual(plan.answers, { gift_note: 'Happy birthday' }, 'a secret answer is never typed into the form');
  });

  it('never answers a billing field from a shipping answer or the other way round', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          { key: 'billing.postal_code', label: 'Billing postal code', required: true, input: { kind: 'text' } },
          { key: 'shipping.postal_code', label: 'Shipping postal code', required: true, input: { kind: 'text' } },
          { key: 'billing.city', label: 'Billing city', required: true, input: { kind: 'text' } },
        ],
      },
      { ...details, city: undefined, postalCode: undefined, answers: { 'shipping.zip': '10001', 'billing.postal': '94107', city: 'Enugu' } },
    );
    assert.deepEqual(plan.missing, [], 'each address uses its own answer');
    assert.deepEqual(plan.answers, {
      'billing.postal_code': '94107',
      'shipping.postal_code': '10001',
      'billing.city': 'Enugu',
    });
    // With only the shipping answer filed, the billing field is not filled from it.
    const missing = planForm(
      {
        kind: 'form',
        fields: [{ key: 'billing.postal_code', label: 'Billing postal code', required: true, input: { kind: 'text' } }],
      },
      { ...details, postalCode: undefined, answers: { 'shipping.zip': '10001' } },
    );
    assert.deepEqual(missing.missing.map((field) => field.key), ['billing.postal_code']);
    assert.deepEqual(missing.answers, {});
  });

  it('names the fields it cannot answer and flags protected ones', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          { key: 'color', label: 'Colour', required: true, selection: { kind: 'one', options: [{ value: 'black' }, { value: 'navy' }] } },
          { key: 'gift_note', label: 'Gift note', required: false, input: { kind: 'text' } },
          { key: 'password', label: 'Password', required: true, handling: 'protected', input: { kind: 'text', display: 'masked' } },
        ],
      },
      details,
    );
    assert.deepEqual(plan.missing.map((field) => field.key), ['color']);
    assert.deepEqual(plan.protectedFields.map((field) => field.key), ['password']);
  });

  it('protects a choice about sending a verification code, and still answers an ordinary choice', () => {
    const plan = planForm(
      {
        kind: 'form',
        fields: [
          {
            key: 'channel',
            label: 'How should we send your verification code?',
            required: true,
            input: { kind: 'choice', selection: { kind: 'one' }, options: [{ value: 'EMAIL', label: 'E-mail' }, { value: 'SMS', label: 'Text message' }] },
          },
          {
            key: 'size',
            label: 'Size',
            required: true,
            input: { kind: 'choice', selection: { kind: 'one' }, options: [{ value: 'M', label: 'Medium' }] },
          },
          { key: 'code', label: 'Verification code', required: true, handling: 'protected', input: { kind: 'text', display: 'masked' } },
        ],
      },
      { ...details, answers: { channel: 'email', size: 'm' } },
    );
    assert.deepEqual(plan.protectedFields.map((field) => field.key), ['channel', 'code'], 'the channel choice is a code field, not something chat answers');
    assert.equal(plan.answers.channel, undefined, 'the channel the one-time code arrives on is never answered from chat');
    assert.equal(plan.answers.size, 'M', 'an ordinary choice still maps the answer to its option, whatever the case');
    assert.deepEqual(plan.missing, [], 'protected fields are handed to the person, not listed as chat questions');
  });
});

describe('CrossmintAdapter quote', () => {
  it('starts a run, answers the store question and quotes the payment request', async () => {
    const formRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_form',
        request: {
          interaction: {
            kind: 'form',
            fields: [
              { key: 'email', label: 'Email', required: true, input: { kind: 'text', autoComplete: 'email' } },
              { key: 'phone', label: 'Phone', required: true, input: { kind: 'text', autoComplete: 'tel' } },
            ],
          },
        },
      },
    };
    const server = await fixture({
      run: formRun,
      onMessage: (body) => {
        const part = body.parts[0];
        if (part?.response?.kind === 'form') return paymentRun();
        return null;
      },
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      assert.equal(terms.merchant, 'crossmint');
      assert.equal(terms.title, 'Canvas tote / Natural');
      assert.equal(terms.quantity, 1);
      assert.equal(terms.total.units, 4250);
      assert.equal(terms.total.currency, 'USD');
      assert.equal(terms.subtotal.units, 3400);
      assert.equal(terms.fees.delivery.units, 599);
      assert.deepEqual(terms.fees.other.map((fee) => fee.units), [251]);
      assert.equal(terms.totalIsFinal, true);
      assert.equal(terms.paymentMethod, 'vaulted_card');
      assert.equal(terms.mode, 'handoff');

      const create = server.calls.find((call) => call.method === 'POST' && call.path === '/');
      const body = create?.body as { request: { startUrl: string; task: string }; browser: { profileId: string }; constraints: { maxCost: { amount: string; currency: string } } };
      assert.equal(body.request.startUrl, 'https://shop.example.com/products/sticker-pack');
      assert.match(body.request.task, /Ship to: Ada Obi/);
      assert.equal(body.browser.profileId, 'bp_1');
      assert.deepEqual(body.constraints.maxCost, { amount: '500000.00', currency: 'NGN' });

      const answer = server.calls.find((call) => call.path === '/run_1/messages');
      assert.deepEqual((answer?.body as { parts: unknown[] }).parts, [
        {
          type: 'input_response',
          requestId: 'req_form',
          action: 'submit',
          response: { kind: 'form', answers: { email: 'ada@example.com', phone: '+2348012345678' } },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('quotes a cinema booking from the showing ticket count, not the default quantity', async () => {
    const cinemaRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_pay',
        request: {
          interaction: {
            kind: 'payment',
            purpose: 'checkout_payment',
            method: 'card',
            amount: {
              kind: 'exact',
              value: '24200.00',
              currency: 'NGN',
              breakdown: [
                { kind: 'item', label: 'THE FOUR Certificate 12a - 2 Seats, BLOCKBUSTER X', quantity: '2', amount: '24000.00' },
                { kind: 'fee', label: 'Booking Fee', amount: '200.00' },
              ],
            },
            merchant: { url: 'https://genesiscinemas.com/', name: 'Genesis Deluxe Cinemas Ltd', countryCode: 'NG' },
          },
        },
      },
    };
    const server = await fixture({ run: cinemaRun });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest({
        itemId: crossmintItemId('https://genesiscinemas.com/lekki-purple/booknow/16442'),
        quantity: 1,
        showing: { film: 'THE FOUR', date: '2026-12-27', time: '14:00', tickets: 2, ticketType: 'BLOCKBUSTER X' },
        guest: { name: 'Ada Obi', email: 'ada@example.com', phone: '+2348012345678' },
      }), context);
      assert.equal(terms.quantity, 2);
      assert.equal(terms.total.units, 2_420_000);
      assert.equal(terms.total.currency, 'NGN');
      assert.equal(terms.subtotal.units, 2_400_000);
      assert.deepEqual(terms.fees.other.map((fee) => fee.units), [20_000]);
      const create = server.calls.find((call) => call.method === 'POST' && call.path === '/');
      const body = create?.body as { request: { task: string }; constraints: { maxCost: { amount: string; currency: string } } };
      assert.match(body.request.task, /Book 2 tickets for the film "THE FOUR" at the showing on 2026-12-27 at 14:00\./);
      assert.match(body.request.task, /Choose 2 of the "BLOCKBUSTER X" ticket\./);
      assert.match(body.request.task, /Guest details: Ada Obi, ada@example\.com, \+2348012345678\./);
      assert.doesNotMatch(body.request.task, /Ship to|standard delivery/);
      assert.equal(body.constraints.maxCost.currency, 'NGN');
    } finally {
      await server.close();
    }
  });

  it('reuses the browser profile and the run across quotes', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await adapter.quote(quoteRequest(), context);
      await adapter.quote(quoteRequest(), context);
      assert.equal(server.calls.filter((call) => call.path === '/browser-profiles').length, 1);
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1);
    } finally {
      await server.close();
    }
  });

  it('finds the existing browser profile when Crossmint already has one', async () => {
    const server = await fixture({ run: paymentRun(), profileStatus: 409 });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await adapter.quote(quoteRequest(), context);
      const create = server.calls.find((call) => call.method === 'POST' && call.path === '/');
      assert.equal((create?.body as { browser: { profileId: string } }).browser.profileId, 'bp_existing');
    } finally {
      await server.close();
    }
  });

  it('asks for the answers it does not have and resumes the same run when they arrive', async () => {
    const formRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_size',
        request: {
          question: 'Which size?',
          interaction: {
            kind: 'form',
            fields: [
              { key: 'size', label: 'Size', required: true, selection: { kind: 'one', options: [{ value: 'S' }, { value: 'M' }] } },
            ],
          },
        },
      },
    };
    const server = await fixture({
      run: formRun,
      onMessage: (body) => (body.parts[0]?.response?.kind === 'form' ? paymentRun() : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await assert.rejects(
        () => adapter.quote(quoteRequest(), context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'invalid_input');
          assert.deepEqual(error.details.missing, ['size']);
          assert.equal((error.details.fields as Array<{ key: string }>)[0]?.key, 'size');
          return true;
        },
      );
      const terms = await adapter.quote(quoteRequest({ answers: { size: 'M' } }), context);
      assert.equal(terms.total.units, 4250);
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1);
      const answer = server.calls.find((call) => call.path === '/run_1/messages');
      assert.deepEqual((answer?.body as { parts: Array<{ response: unknown }> }).parts[0]?.response, {
        kind: 'form',
        answers: { size: 'M' },
      });
    } finally {
      await server.close();
    }
  });

  it('answers a store’s billing form from the person’s name and the quote answers under other keys', async () => {
    const billingRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_billing',
        request: {
          interaction: {
            kind: 'form',
            fields: [
              { key: 'billing.first_name', label: 'First name', required: true, input: { kind: 'text' } },
              { key: 'billing.last_name', label: 'Last name', required: true, input: { kind: 'text' } },
              { key: 'postal', label: 'Postal code', required: true, input: { kind: 'text' } },
            ],
          },
        },
      },
    };
    const server = await fixture({
      run: billingRun,
      onMessage: (body) => (body.parts[0]?.response?.kind === 'form' ? paymentRun() : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest({
        guest: { name: 'Ada Obi', email: 'ada@example.com', phone: '+2348012345678' },
        answers: { zip: '10001' },
      }), context);
      assert.equal(terms.total.units, 4250);
      const answer = server.calls.find((call) => call.path === '/run_1/messages');
      assert.deepEqual((answer?.body as { parts: Array<{ response: unknown }> }).parts[0]?.response, {
        kind: 'form',
        answers: { 'billing.first_name': 'Ada', 'billing.last_name': 'Obi', postal: '10001' },
      });
    } finally {
      await server.close();
    }
  });

  it('refuses a store that asks for a password or one-time code', async () => {
    const server = await fixture({
      run: {
        runId: 'run_1',
        status: 'awaiting_input',
        requiredAction: {
          requestId: 'req_login',
          request: {
            interaction: {
              kind: 'form',
              fields: [{ key: 'password', label: 'Password', required: true, handling: 'protected' }],
            },
          },
        },
      },
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await assert.rejects(
        () => adapter.quote(quoteRequest(), context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'merchant_blocked');
          assert.equal(error.details.next_action, 'sign_in_required');
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });

  it('maps a blocked or failed run to the right refusal', async () => {
    for (const [run, code] of [
      [{ runId: 'run_1', status: 'blocked', result: { code: 'merchant.human_verification_required', summary: 'The store asked for a human check.' } }, 'merchant_blocked'],
      [{ runId: 'run_1', status: 'blocked', result: { code: 'policy.max_cost_exceeded', summary: 'Above the cap.' } }, 'spend_cap'],
      [{ runId: 'run_1', status: 'blocked', result: { code: 'merchant.payment_declined', summary: 'The card was declined.' } }, 'payment_failed'],
      [{ runId: 'run_1', status: 'failed', reason: 'input_expired' }, 'quote_expired'],
      [{ runId: 'run_1', status: 'failed', reason: 'reconciliation_required' }, 'outcome_unknown'],
      [{ runId: 'run_1', status: 'failed', reason: 'runtime_error' }, 'store_unavailable'],
      [{ runId: 'run_1', status: 'cancelled' }, 'conflict'],
    ] as Array<[CrossmintCheckoutRun, string]>) {
      const server = await fixture({ run });
      try {
        const adapter = adapterFor(server.origin, readyVault());
        await assert.rejects(
          () => adapter.quote(quoteRequest(), context),
          (error: unknown) => {
            assert.ok(error instanceof CommerceError, `expected CommerceError for ${run.status}`);
            assert.equal(error.code, code, `wrong code for ${JSON.stringify(run)}`);
            return true;
          },
        );
      } finally {
        await server.close();
      }
    }
  });

  it('starts a new run when the delivery address changes, cancelling the old one', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await adapter.quote(quoteRequest(), context);
      const other = quoteRequest({
        delivery: { type: 'address', address: { ...address, street: '5 Abakaliki Road', city: 'Enugu' } },
      });
      const terms = await adapter.quote(other, context);
      assert.equal(terms.total.units, 4250);
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 2);
      assert.equal(server.calls.filter((call) => call.path === '/run_1/cancel').length, 1);
    } finally {
      await server.close();
    }
  });

  it('answers a still-preparing checkout as a resumable pending quote', async () => {
    const server = await fixture({ run: { runId: 'run_1', status: 'running' } });
    try {
      const adapter = new CrossmintAdapter({
        client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: server.origin }),
        vault: readyVault() as never,
        pollMs: 5,
        waitMs: 40,
        now: () => 1_800_000_000_000,
      });
      await assert.rejects(
        () => adapter.quote(quoteRequest(), context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'store_unavailable');
          assert.equal(error.details.pending, true);
          assert.equal(error.details.run_id, 'run_1');
          assert.equal(error.details.status, 'running');
          assert.match(String(error.details.next_step), /quote again/i);
          return true;
        },
      );
      // The run is kept: quoting the same item and delivery reads the same run
      // again, and naming its run_id does too, without starting a second checkout.
      server.runs.set('run_1', paymentRun());
      const terms = await adapter.quote(quoteRequest(), context);
      assert.equal(terms.total.units, 4250);
      const named = await adapter.quote(quoteRequest({ runId: 'run_1' }), context);
      assert.equal(named.total.units, 4250);
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1);
    } finally {
      await server.close();
    }
  });

  it('refuses a run_id that is not the remembered checkout, or one for another delivery', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await assert.rejects(
        () => adapter.quote(quoteRequest({ runId: 'run_other' }), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'not_found' && error.details.run_id === 'run_other',
      );
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 0);
      const terms = await adapter.quote(quoteRequest(), context);
      assert.equal(terms.total.units, 4250);
      await assert.rejects(
        () => adapter.quote(quoteRequest({ runId: 'run_1', delivery: { type: 'address', address: { ...address, street: '9 Nike Lake Road' } } }), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
      );
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1);
    } finally {
      await server.close();
    }
  });

  it('refuses to quote a new purchase while a run may already be paying', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      let paid = false;
      const adapter = new CrossmintAdapter({
        client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: server.origin }),
        vault: readyVault() as never,
        pollMs: 5,
        waitMs: 60,
        now: () => 1_800_000_000_000,
      });
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      paid = true;
      await assert.rejects(
        () => adapter.quote(quoteRequest({ delivery: { type: 'address', address: { ...address, street: '9 Nike Lake Road' } } }), context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'conflict');
          assert.match(error.message, /may already be paying/);
          return true;
        },
      );
      void paid;
      assert.equal(server.calls.filter((call) => call.path === '/run_1/cancel').length, 0);
    } finally {
      await server.close();
    }
  });

  it('starts a fresh run for a later purchase after one has paid', async () => {
    let paidOnce = false;
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' && !paidOnce ? ((paidOnce = true), succeededRun()) : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const placed = await adapter.startOrder(
        { terms, approvalUrl: 'https://bailey.example/approve?order=ord_1', maxSpend: moneyFromUnits(5000, 'USD'), userRefHash: 'user_hash_abc' },
        context,
      );
      assert.equal(placed.merchantOrderId, 'EX-1001');
      // The same link for a different address: the paid run is replaced, not refused.
      const terms2 = await adapter.quote(
        quoteRequest({ delivery: { type: 'address', address: { ...address, street: '7 Ogui Road' } } }),
        context,
      );
      assert.equal(terms2.total.units, 4250);
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 2);
    } finally {
      await server.close();
    }
  });

  it('refuses to place an order whose delivery no longer matches the run', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const moved = { ...terms, delivery: { ...terms.delivery, targetHash: 'other-address' } };
      await assert.rejects(
        () =>
          adapter.startOrder(
            { terms: moved, approvalUrl: 'https://bailey.example/approve?order=ord_1', maxSpend: moneyFromUnits(5000, 'USD'), userRefHash: 'user_hash_abc' },
            context,
          ),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
      );
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0);
    } finally {
      await server.close();
    }
  });

  it('refuses to pay when the configured vault is not Crossmint', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const agentcard = { id: 'agentcard', enabled: true, prepare: async () => ({ transactionId: 'card_1', nextAction: 'payment_ready' }) };
      const adapter = adapterFor(server.origin, agentcard);
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            { terms, approvalUrl: 'https://bailey.example/approve?order=ord_1', maxSpend: moneyFromUnits(5000, 'USD'), userRefHash: 'user_hash_abc' },
            context,
          ),
        (error: unknown) => error instanceof CommerceError && error.code === 'rail_unavailable',
      );
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0);
    } finally {
      await server.close();
    }
  });

  it('refuses a currency it cannot represent', async () => {
    const server = await fixture({
      run: paymentRun({
        requiredAction: {
          requestId: 'req_pay',
          request: {
            interaction: {
              kind: 'payment',
              method: 'card',
              amount: { kind: 'exact', value: '30.00', currency: 'GBP' },
              merchant: { url: 'https://shop.example.co.uk', name: 'UK Shop', countryCode: 'GB' },
            },
          },
        },
      }),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      await assert.rejects(
        () => adapter.quote(quoteRequest(), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
      );
    } finally {
      await server.close();
    }
  });
});

describe('CrossmintAdapter startOrder', () => {
  const termsFor = async (origin: string) => {
    const adapter = adapterFor(origin, readyVault());
    const terms = await adapter.quote(quoteRequest(), context);
    return { adapter, terms };
  };

  it('creates the order intent, pays the payment request and returns the receipt', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      const placed = await adapter.startOrder(request, context);
      assert.equal(placed.merchantOrderId, 'EX-1001');
      assert.equal(placed.url, 'https://shop.example.com/products/sticker-pack');
      assert.match(placed.reply ?? '', /Ordered one canvas tote/);
      assert.equal(vaultCalls.length, 1);
      const purchase = vaultCalls[0]!.purchase as { domain: string; merchantName: string; countryCode: string; total: { units: number }; userRefHash: string };
      assert.equal(purchase.domain, 'shop.example.com');
      assert.equal(purchase.merchantName, 'Example Shop');
      assert.equal(purchase.countryCode, 'US');
      assert.equal(purchase.total.units, 4250);
      assert.equal(purchase.userRefHash, 'user_hash_abc');
      const pay = server.calls.find((call) => call.path === '/run_1/messages');
      assert.deepEqual((pay?.body as { parts: unknown[] }).parts, [
        {
          type: 'input_response',
          requestId: 'req_pay',
          action: 'submit',
          response: { kind: 'payment', orderIntentId: 'oi_1' },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('refuses a second payment request after a payment was submitted instead of minting a second allowance', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? repricedPaymentRun('req_pay2', '50.00') : null),
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () => adapter.startOrder({
          terms,
          approvalUrl: 'https://bailey.example/approve?order=ord_1',
          maxSpend: moneyFromUnits(5000, 'USD'),
          userRefHash: 'user_hash_abc',
          orderId: 'ord_1',
          cardConsent: consentFor('ord_1', moneyFromUnits(4250, 'USD')),
        }, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      assert.equal(vaultCalls.length, 1, 'no second allowance was prepared for the submitted payment');
      const answers = server.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/messages'));
      assert.equal(answers.length, 1, 'the second payment request was never answered');
    } finally {
      await server.close();
    }
  });

  it('passes the order’s fresh passkey approval to the vault so the card rail does not verify again', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
        orderId: 'ord_1',
        cardConsent: consentFor('ord_1', moneyFromUnits(4250, 'USD')),
      };
      await adapter.startOrder(request, context);
      const handed = (vaultCalls[0]!.purchase as { cardConsent?: { order_id: string; total: { units: number } } }).cardConsent;
      assert.equal(handed?.order_id, 'ord_1');
      assert.equal(handed?.total.units, 4250);
      assert.equal(vaultCalls[0]!.key, 'ord_1', 'the order id is the allowance key, so a retry resumes the same allowance');

      // Without a fresh approval the vault's own verification is what pays.
      const second = await fixture({
        run: paymentRun(),
        onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
      });
      try {
        const unapproved: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
        const plain = adapterFor(second.origin, readyVault(unapproved));
        const plainTerms = await plain.quote(quoteRequest(), context);
        await plain.startOrder({ ...request, terms: plainTerms, cardConsent: undefined }, context);
        assert.equal((unapproved[0]!.purchase as { cardConsent?: unknown }).cardConsent, undefined, 'no consent is forwarded without a fresh approval');
      } finally {
        await second.close();
      }
    } finally {
      await server.close();
    }
  });

  it('asks for the passkey approval when the card rail is pending verification', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
    });
    try {
      let verified = false;
      const vault = {
        id: 'crossmint',
        enabled: true,
        prepare: async () => (verified ? { transactionId: 'oi_2', nextAction: 'payment_ready' } : { transactionId: 'oi_1', nextAction: 'verification_required' }),
      };
      const adapter = adapterFor(server.origin, vault);
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'approval_required');
          assert.equal(error.details.order_intent_id, 'oi_1');
          assert.equal(error.details.next_action, 'verification_required');
          return true;
        },
      );
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0);
      // A retry while verification is still required must not submit the payment.
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_required',
      );
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0, 'a saved allowance is not paid while verification is still required');
      verified = true;
      const placed = await adapter.startOrder(request, context);
      assert.equal(placed.merchantOrderId, 'EX-1001');
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1);
    } finally {
      await server.close();
    }
  });

  it('refuses a total above the approved ceiling', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            {
              terms,
              approvalUrl: 'https://bailey.example/approve?order=ord_1',
              maxSpend: moneyFromUnits(4000, 'USD'),
              userRefHash: 'user_hash_abc',
            },
            context,
          ),
        (error: unknown) => error instanceof CommerceError && error.code === 'approval_changed',
      );
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0);
    } finally {
      await server.close();
    }
  });

  it('refuses a payment total the person did not approve, before preparing or answering it', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      // The store's checkout adds a fee at payment: within the ceiling, but not
      // the total the person approved.
      server.runs.set('run_1', repricedPaymentRun('req_pay', '45.00'));
      await assert.rejects(
        () =>
          adapter.startOrder(
            {
              terms,
              approvalUrl: 'https://bailey.example/approve?order=ord_1',
              maxSpend: moneyFromUnits(5000, 'USD'),
              userRefHash: 'user_hash_abc',
              orderId: 'ord_1',
              approvedTotal: terms.total,
            },
            context,
          ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'approval_changed');
          assert.deepEqual((error.details.total as { units: number }).units, 4500);
          return true;
        },
      );
      assert.equal(vaultCalls.length, 0, 'no allowance was prepared for a total the person did not approve');
      assert.equal(server.calls.filter((call) => call.path === '/run_1/messages').length, 0, 'the store was never answered at that total');
    } finally {
      await server.close();
    }
  });

  it('restarts the checkout when the store’s question expired while the person was approving the allowance', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      // The payment question expires while the person is approving the allowance.
      server.runs.set('run_1', { runId: 'run_1', status: 'failed', reason: 'input_expired' });
      const placed = await adapter.startOrder(
        {
          terms,
          approvalUrl: 'https://bailey.example/approve?order=ord_1',
          maxSpend: moneyFromUnits(5000, 'USD'),
          userRefHash: 'user_hash_abc',
          orderId: 'ord_1',
          approvedTotal: terms.total,
        },
        context,
      );
      assert.equal(placed.merchantOrderId, 'EX-1001');
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 2, 'a fresh checkout was started for the same purchase');
      assert.ok(server.calls.some((call) => call.path === '/run_2/messages'), 'the payment was answered on the fresh run');
      assert.equal(vaultCalls.length, 1);
    } finally {
      await server.close();
    }
  });

  it('surfaces a decline the store states in its own words instead of a sign-in ask', async () => {
    const declined: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_verify',
        request: {
          question: 'Your payment was declined. Enter the code we sent to your email to verify your account.',
          interaction: {
            kind: 'form',
            fields: [{ key: 'code', label: 'Verification code', required: true, handling: 'protected', input: { kind: 'text' } }],
          },
        },
      },
    };
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? declined : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            {
              terms,
              approvalUrl: 'https://bailey.example/approve?order=ord_1',
              maxSpend: moneyFromUnits(5000, 'USD'),
              userRefHash: 'user_hash_abc',
              approvedTotal: terms.total,
            },
            context,
          ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'payment_failed');
          assert.match(error.message, /declined/);
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });

  it('asks the person for the bank’s one-time code after the card payment was submitted, and finishes the same order once it is entered', async () => {
    const otpRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_otp',
        expiresAt: '2027-01-01T15:24:59.778Z',
        request: {
          question: 'Your bank sent a one-time verification code to your email for the $42.50 Example Shop payment. Please enter the 6-digit code.',
          expiresAt: '2027-01-01T15:24:59.778Z',
          interaction: {
            kind: 'form',
            fields: [
              {
                key: 'otp',
                label: 'Verification code sent to your email',
                required: true,
                handling: 'protected',
                input: { kind: 'text', placeholder: 'Code' },
              },
            ],
          },
        },
      },
    };
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => {
        const part = body.parts[0];
        if (part?.response?.kind === 'payment') return otpRun;
        if (part?.response?.kind === 'form') {
          const otp = part.response.answers?.otp as { protectedInputId?: string } | undefined;
          return otp?.protectedInputId === 'pi_1' ? succeededRun() : otpRun;
        }
        return null;
      },
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = adapterFor(server.origin, readyVault(vaultCalls));
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
        orderId: 'ord_1',
        approvedTotal: terms.total,
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'approval_required');
          assert.equal(error.details.next_action, 'protected_input');
          assert.equal(error.details.run_id, 'run_1');
          assert.equal(error.details.request_id, 'req_otp');
          assert.deepEqual(error.details.protected_keys, ['otp']);
          assert.deepEqual(error.details.fields, [
            {
              key: 'otp',
              label: 'Verification code sent to your email',
              required: true,
              handling: 'protected',
              input: { kind: 'text', placeholder: 'Code' },
            },
          ]);
          assert.equal(error.details.expires_at, '2027-01-01T15:24:59.778Z');
          assert.match(error.message, /one-time verification code/);
          return true;
        },
      );
      assert.equal(vaultCalls.length, 1, 'no second allowance was minted for the same payment');

      // The code never reaches this server: the page posts the reference Crossmint gave it.
      await adapter.submitProtectedInput('user_hash_abc', 'run_1', 'req_otp', { otp: { protectedInputId: 'pi_1' } });
      const answer = server.calls.find((call) => call.path === '/run_1/messages' && (call.body as { parts?: Array<{ response?: { kind?: string } }> }).parts?.[0]?.response?.kind === 'form');
      assert.deepEqual((answer?.body as { parts: Array<{ response: unknown }> }).parts[0]?.response, {
        kind: 'form',
        answers: { otp: { protectedInputId: 'pi_1' } },
      });

      const placed = await adapter.startOrder(request, context);
      assert.equal(placed.merchantOrderId, 'EX-1001');
      assert.equal(vaultCalls.length, 1, 'the same allowance carried the payment');
    } finally {
      await server.close();
    }
  });

  it('says the card was rejected, with the checkout’s own words, its choices and the store’s link, when it asks how to proceed', async () => {
    const declinedRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_choice',
        expiresAt: '2027-01-02T08:43:57.819Z',
        request: {
          question: 'The $42.50 card payment for the Canvas tote was not accepted — the checkout says "There was an issue processing your payment. Try again with a different payment method." How would you like to proceed?',
          expiresAt: '2027-01-02T08:43:57.819Z',
          interaction: {
            kind: 'form',
            fields: [
              {
                key: 'payment_choice',
                label: 'Payment method',
                required: true,
                handling: 'standard',
                input: {
                  kind: 'choice',
                  selection: { kind: 'one' },
                  options: [
                    { value: 'same_card', label: 'Try the same Visa card again ($42.50)' },
                    { value: 'other_card', label: 'Use a different card' },
                    { value: 'shop_pay', label: 'Shop Pay' },
                    { value: 'apple_pay', label: 'Apple Pay' },
                    { value: 'paypal', label: 'PayPal' },
                    { value: 'afterpay', label: 'Afterpay' },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? declinedRun : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            {
              terms,
              approvalUrl: 'https://bailey.example/approve?order=ord_1',
              maxSpend: moneyFromUnits(5000, 'USD'),
              userRefHash: 'user_hash_abc',
              orderId: 'ord_1',
              approvedTotal: terms.total,
            },
            context,
          ),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'invalid_input');
          assert.equal(error.details.payment_declined, true);
          assert.equal(error.details.decline_message, 'There was an issue processing your payment. Try again with a different payment method.');
          assert.equal(error.details.question, declinedRun.requiredAction?.request?.question);
          assert.deepEqual(error.details.missing, ['payment_choice']);
          assert.equal((error.details.fields as Array<{ key: string }>)[0]?.key, 'payment_choice');
          assert.deepEqual(error.details.choices, [
            { value: 'same_card', label: 'Try the same Visa card again ($42.50)' },
            { value: 'other_card', label: 'Use a different card' },
            { value: 'shop_pay', label: 'Shop Pay' },
            { value: 'apple_pay', label: 'Apple Pay' },
            { value: 'paypal', label: 'PayPal' },
            { value: 'afterpay', label: 'Afterpay' },
          ]);
          assert.equal(error.details.handoff_url, 'https://shop.example.com/products/sticker-pack');
          assert.equal(error.details.expires_at, '2027-01-02T08:43:57.819Z');
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });

  it('reuses the order intent when the checkout is read again after a timeout', async () => {
    let paid = false;
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => {
        if (body.parts[0]?.response?.kind === 'payment') {
          paid = true;
          return null;
        }
        return null;
      },
    });
    try {
      const vaultCalls: Array<{ purchase: unknown; maxSpend: unknown; key: string }> = [];
      const adapter = new CrossmintAdapter({
        client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: server.origin }),
        vault: readyVault(vaultCalls) as never,
        pollMs: 5,
        waitMs: 60,
        now: () => 1_800_000_000_000,
      });
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      assert.equal(paid, true);
      // The run now reports the receipt; reading again must not mint a second intent.
      server.runs.set('run_1', succeededRun());
      const placed = await adapter.startOrder(request, context);
      assert.equal(placed.merchantOrderId, 'EX-1001');
      assert.equal(vaultCalls.length, 1);
    } finally {
      await server.close();
    }
  });

  it('reports a declined payment and a blocked checkout as failures', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) =>
        body.parts[0]?.response?.kind === 'payment'
          ? { runId: 'run_1', status: 'blocked', result: { code: 'merchant.payment_declined', summary: 'The card was declined.' } }
          : null,
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            { terms, approvalUrl: 'https://bailey.example/approve?order=ord_1', maxSpend: moneyFromUnits(5000, 'USD'), userRefHash: 'user_hash_abc' },
            context,
          ),
        (error: unknown) => error instanceof CommerceError && error.code === 'payment_failed',
      );
    } finally {
      await server.close();
    }
  });

  it('answers a retried startOrder with the same outcome after a reconciliation failure', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) =>
        body.parts[0]?.response?.kind === 'payment'
          ? { runId: 'run_1', status: 'failed', reason: 'reconciliation_required' }
          : null,
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      // The retry reads the same run and gets the same answer, not a conflict.
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
    } finally {
      await server.close();
    }
  });

  it('answers a retried startOrder with the same placed reference', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => (body.parts[0]?.response?.kind === 'payment' ? succeededRun() : null),
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      const first = await adapter.startOrder(request, context);
      const second = await adapter.startOrder(request, context);
      assert.deepEqual(second, first);
      assert.equal(second.merchantOrderId, 'EX-1001');
    } finally {
      await server.close();
    }
  });

  it('does not start a second checkout when a paid run needs reconciliation', async () => {
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) =>
        body.parts[0]?.response?.kind === 'payment'
          ? { runId: 'run_1', status: 'failed', reason: 'reconciliation_required' }
          : null,
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      const createsBefore = server.calls.filter((call) => call.method === 'POST' && call.path === '/').length;
      await assert.rejects(
        () => adapter.quote(quoteRequest(), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, createsBefore);
    } finally {
      await server.close();
    }
  });

  it('keeps a run protected when the payment answer times out', async () => {
    const server = await fixture({
      run: paymentRun(),
      // The payment answer is accepted after 800ms, past the client's 200ms timeout.
      delayPaymentMs: 800,
    });
    try {
      const slow = new CrossmintAdapter({
        client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: server.origin, timeoutMs: 200 }),
        vault: readyVault() as never,
        pollMs: 5,
        waitMs: 500,
        now: () => 1_800_000_000_000,
      });
      const terms = await slow.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
      };
      // The payment submission itself times out: the outcome is unknown.
      await assert.rejects(
        () => slow.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'outcome_unknown',
      );
      const createsBefore = server.calls.filter((call) => call.method === 'POST' && call.path === '/').length;
      await assert.rejects(
        () => slow.quote(quoteRequest({ delivery: { type: 'address', address: { ...address, street: '9 Nike Lake Road' } } }), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
      );
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, createsBefore);
    } finally {
      await server.close();
    }
  });

  it('never starts a new checkout when the submitted payment completed the run while the person was answering', async () => {
    const billingRun: CrossmintCheckoutRun = {
      runId: 'run_1',
      status: 'awaiting_input',
      requiredAction: {
        requestId: 'req_billing',
        request: {
          interaction: {
            kind: 'form',
            fields: [{ key: 'gift_note', label: 'Gift note', required: true, input: { kind: 'text' } }],
          },
        },
      },
    };
    const server = await fixture({
      run: paymentRun(),
      onMessage: (body) => {
        const kind = body.parts[0]?.response?.kind;
        if (kind === 'payment') return billingRun;
        if (kind === 'form') return succeededRun();
        return null;
      },
    });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      const request: StartOrderRequest = {
        terms,
        approvalUrl: 'https://bailey.example/approve?order=ord_1',
        maxSpend: moneyFromUnits(5000, 'USD'),
        userRefHash: 'user_hash_abc',
        orderId: 'ord_1',
        cardConsent: consentFor('ord_1', moneyFromUnits(4250, 'USD')),
      };
      await assert.rejects(
        () => adapter.startOrder(request, context),
        (error: unknown) => error instanceof CommerceError && error.code === 'invalid_input' && (error.details.missing as string[])[0] === 'gift_note',
      );
      // The person answers; the checkout completes on the payment already submitted.
      await assert.rejects(
        () => adapter.quote(quoteRequest({ answers: { gift_note: 'Happy birthday' } }), context),
        (error: unknown) => {
          assert.ok(error instanceof CommerceError);
          assert.equal(error.code, 'conflict');
          assert.equal(error.details.next_action, 'pay_with_vault');
          return true;
        },
      );
      assert.equal(server.calls.filter((call) => call.method === 'POST' && call.path === '/').length, 1, 'no second checkout was started');
      // The order's own pay call records the placement from the same run.
      const placed = await adapter.startOrder(request, context);
      assert.equal(placed.merchantOrderId, 'EX-1001');
    } finally {
      await server.close();
    }
  });

  it('refuses to place an order that was never quoted', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const terms = await adapter.quote(quoteRequest(), context);
      await assert.rejects(
        () =>
          adapter.startOrder(
            {
              terms: { ...terms, itemId: crossmintItemId('https://other.example.com/p/2') },
              approvalUrl: 'https://bailey.example/approve?order=ord_1',
              maxSpend: moneyFromUnits(5000, 'USD'),
              userRefHash: 'user_hash_abc',
            },
            context,
          ),
        (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
      );
    } finally {
      await server.close();
    }
  });
});

describe('CrossmintAdapter search and item', () => {
  it('does not pretend to search a catalogue and does not price an item without a run', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = adapterFor(server.origin, readyVault());
      const found = await adapter.search({ query: 'tote bag', limit: 5 }, context);
      assert.deepEqual(found.items, []);
      assert.match(found.note ?? '', /product link/);
      await assert.rejects(
        () => adapter.item(crossmintItemId('https://shop.example.com/products/sticker-pack'), context),
        (error: unknown) => error instanceof CommerceError && error.code === 'merchant_unsupported',
      );
      assert.equal(await adapter.getStatus({ merchantOrderId: 'EX-1001' }, context), null);
    } finally {
      await server.close();
    }
  });

  it('turns a catalogue shelf into Crossmint item ids, so the product link is quoted through Crossmint', async () => {
    const server = await fixture({ run: paymentRun() });
    try {
      const adapter = new CrossmintAdapter({
        client: new CrossmintCheckoutsClient({ serverKey: 'sk_test', baseUrl: server.origin }),
        vault: readyVault() as never,
        catalogue: async () => ({
          cached: false,
          items: [
            { id: 'opencommerce:p_1@Amazon', merchant: 'opencommerce', title: 'Air Force 1', price: { currency: 'USD', units: 10_999 }, image: '', url: 'https://www.amazon.com/dp/B00NTCH52W' },
            { id: 'opencommerce:p_2@Amazon', merchant: 'opencommerce', title: 'No link', price: { currency: 'USD', units: 1_000 }, image: '', url: '' },
          ],
        }),
      });
      const found = await adapter.search({ query: 'air force 1', limit: 5 }, context);
      assert.equal(found.items.length, 1);
      assert.equal(found.items[0]?.id, 'crossmint:https://www.amazon.com/dp/B00NTCH52W');
      assert.equal(found.items[0]?.merchant, 'crossmint');
      assert.equal(found.items[0]?.title, 'Air Force 1');
      assert.equal(found.note, undefined);
    } finally {
      await server.close();
    }
  });
});
