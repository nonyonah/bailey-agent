import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceClient } from '../../commerce/src/sdk/client.ts';
import type { ChatCompleter, ChatMessage, LlmTool, ModelReply } from '../src/agent/llm.ts';
import { ClerkPeople, People } from '../src/identity.ts';
import { createAgentService, trimHistory } from '../src/server.ts';
import { AgentStore } from '../src/store.ts';
import { WhatsAppClient } from '../src/whatsapp/client.ts';

const APP_SECRET = 'test-app-secret';
const VERIFY_TOKEN = 'verify-token-1234567890';
const WA_ID = '2348012345678';
const WA_ID_BUY = '2348012345679';
const WA_ID_FIRST = '2348012345680';
const WA_ID_PASSKEY = '2348012345681';

interface Captured {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly authorization: string | undefined;
}

async function fakeHttp(handler: (req: { method: string; url: string; body: Record<string, unknown> | null }) => { status?: number; body: unknown }): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
      const body = raw === '' ? null : (JSON.parse(raw) as Record<string, unknown>);
      requests.push({ path: req.url ?? '', body: body ?? {}, authorization: req.headers.authorization });
      const answer = handler({ method: req.method ?? 'GET', url: req.url ?? '', body });
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

class ScriptedModel implements ChatCompleter {
  readonly prompts: ChatMessage[][] = [];
  readonly #replies: Array<ModelReply | Error>;
  #at = 0;

  constructor(replies: Array<ModelReply | Error>) {
    this.#replies = replies;
  }

  async complete(input: { readonly messages: readonly ChatMessage[]; readonly tools: readonly LlmTool[] }): Promise<ModelReply> {
    this.prompts.push([...input.messages]);
    const next = this.#replies[this.#at] ?? new Error('the scripted model ran out of replies');
    this.#at += 1;
    if (next instanceof Error) throw next;
    return next;
  }
}

function signed(waId: string, messages: unknown[], contacts: unknown[] = [{ profile: { name: 'Nonso' }, wa_id: waId }]): string {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba_1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', contacts, messages } }] }],
  });
  const signature = `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
  return JSON.stringify({ body, signature });
}

function textMessage(waId: string, id: string, text: string): unknown {
  return { from: waId, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } };
}

// One database for the file: PGlite is Postgres compiled to WebAssembly, and
// starting it per test is the slowest thing here.
let directory = '';
let store: AgentStore;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-agent-server-'));
  store = await AgentStore.open(path.join(directory, 'agent.db'));
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('the WhatsApp service, end to end', () => {
  it('answers a person’s message through the model and the commerce API, and ignores a redelivery', async () => {
    const graph = await fakeHttp(() => ({ status: 200, body: { messages: [{ id: 'wamid.OUT' }] } }));
    const clerk = await fakeHttp((req) => {
      if (req.method === 'GET') return { status: 200, body: [] };
      return { status: 200, body: { id: 'user_minted_1' } };
    });
    const commerce = await fakeHttp((req) => {
      if (req.url === '/v1/search') {
        return {
          status: 200,
          body: {
            cached: false,
            items: [{ id: 'chowdeck:1', merchant: 'chowdeck', title: 'AA batteries, 2-pack', price: { amount: '2100.00', currency: 'NGN' }, image: '', url: 'https://chowdeck.test/item/1' }],
          },
        };
      }
      return { status: 404, body: { error: 'not_found', message: 'no such route' } };
    });
    const model = new ScriptedModel([
      { content: '', toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"query":"AA batteries"}' }] },
      { content: 'Chowdeck has AA batteries, 2-pack for ₦2,100. Do you want me to quote one?', toolCalls: [] },
    ]);
    const service = createAgentService({
      whatsapp: new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: graph.url }),
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      // The subscription challenge.
      const challenge = await fetch(`${url}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=abc123`);
      assert.equal(challenge.status, 200);
      assert.equal(await challenge.text(), 'abc123');
      const refused = await fetch(`${url}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123`);
      assert.equal(refused.status, 403);

      // A body that is not signed by Meta is refused before anything reads it.
      const forged = await fetch(`${url}/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: signed(WA_ID, [textMessage(WA_ID, 'wamid.1', 'hi')]) });
      assert.equal(forged.status, 401);

      const { body, signature } = JSON.parse(signed(WA_ID, [textMessage(WA_ID, 'wamid.1', 'how much are AA batteries?')])) as { body: string; signature: string };
      const delivered = await fetch(`${url}/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
        body,
      });
      assert.equal(delivered.status, 200);
      assert.equal(await delivered.text(), 'EVENT_RECEIVED');
      await service.queue.idle();

      // The typing bubble, then the answer, both to the person's number.
      assert.equal(graph.requests[0]?.path, '/v22.0/1234567890/messages');
      assert.deepEqual(graph.requests[0]?.body, {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.1',
        typing_indicator: { type: 'text' },
      });
      assert.deepEqual(graph.requests[1]?.body, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: WA_ID,
        type: 'text',
        text: { preview_url: false, body: 'Chowdeck has AA batteries, 2-pack for ₦2,100. Do you want me to quote one?' },
      });

      // The tool ran as the Clerk user the number was linked to.
      assert.equal(clerk.requests.find((request) => request.path === '/users' && request.body.external_id !== undefined)?.body.external_id, `wa:${WA_ID}`);
      assert.equal(commerce.requests.find((request) => request.path === '/v1/search')?.body.user_ref, 'user_minted_1');
      assert.equal(await store.identity(WA_ID), 'user_minted_1');
      const session = await store.session(WA_ID);
      assert.equal(session.messages.length, 4);
      assert.equal(session.messages[0]?.role, 'user');

      // WhatsApp redelivers the same message id: nothing more is said.
      const before = graph.requests.length;
      const again = await fetch(`${url}/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
        body,
      });
      assert.equal(again.status, 200);
      await service.queue.idle();
      assert.equal(graph.requests.length, before);

      // The health check answers on its own.
      const health = await (await fetch(`${url}/healthz`)).json() as Record<string, unknown>;
      assert.equal(health.ok, true);
    } finally {
      await service.close();
      await graph.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('sends an approval link as its own message and gives the model a result without the URL', async () => {
    const graph = await fakeHttp(() => ({ status: 200, body: { messages: [{ id: 'wamid.OUT' }] } }));
    const clerk = await fakeHttp((req) => (req.method === 'GET' ? { status: 200, body: [] } : { status: 200, body: { id: 'user_minted_1' } }));
    const approval = 'https://review.bailey.test/approve?order=ord_1&sig=abc';
    const commerce = await fakeHttp((req) => {
      if (req.url === '/v1/quote') {
        return {
          status: 200,
          body: {
            quote_id: 'qte_1',
            merchant: 'chowdeck',
            title: 'AA batteries, 2-pack',
            quantity: 2,
            unit_price: { amount: '2100.00', currency: 'NGN' },
            subtotal: { amount: '4200.00', currency: 'NGN' },
            fees: { delivery: { amount: '0.00', currency: 'NGN' }, service: { amount: '0.00', currency: 'NGN' }, other: [] },
            delivery: 'Lekki',
            total: { amount: '4200.00', currency: 'NGN' },
            payment_method: 'wallet',
            mode: 'handoff',
            say_this: 'It is ₦4,200 from Chowdeck — go ahead?',
          },
        };
      }
      if (req.url === '/v1/orders') {
        return {
          status: 201,
          body: {
            order_id: 'ord_1',
            status: 'awaiting_approval',
            merchant: 'chowdeck',
            title: 'AA batteries, 2-pack',
            quantity: 2,
            total: { amount: '4200.00', currency: 'NGN' },
            approval_required: true,
            approved: false,
            receipt: null,
            updated_at: '2026-12-23T13:00:00.000Z',
            approval_url: approval,
            next_step: 'Send this approval link to the person.',
          },
        };
      }
      return { status: 404, body: { error: 'not_found', message: 'no such route' } };
    });
    const model = new ScriptedModel([
      {
        content: '',
        toolCalls: [
          {
            id: 'call_buy',
            name: 'buy',
            arguments: JSON.stringify({
              item_id: 'chowdeck:1',
              delivery: { latitude: 6.5244, longitude: 3.3792 },
              max_spend: { amount: '4200.00', currency: 'NGN' },
              idempotency_key: 'k-1',
              quantity: 2,
            }),
          },
        ],
      },
      { content: `Done. Open the approval link I just sent to approve it.\n${approval}`, toolCalls: [] },
    ]);
    const service = createAgentService({
      whatsapp: new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: graph.url }),
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      const { body, signature } = JSON.parse(signed(WA_ID_BUY, [textMessage(WA_ID_BUY, 'wamid.9', 'yes, buy it')])) as { body: string; signature: string };
      const delivered = await fetch(`${url}/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body });
      assert.equal(delivered.status, 200);
      await service.queue.idle();

      const texts = graph.requests.filter((request) => request.body.type === 'text').map((request) => (request.body.text as { body: string }).body);
      // The link is its own message, straight from the tool result, before the words.
      assert.deepEqual(texts, [approval, 'Done. Open the approval link I just sent to approve it.']);
      // The model read the tool result with the link already gone.
      const toolResult = model.prompts[1]?.find((message) => message.role === 'tool')?.content ?? '';
      assert.equal(toolResult.includes(approval), false);
      assert.match(toolResult, /"link_sent":true/);
    } finally {
      await service.close();
      await graph.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('explains why on a first open and sends the verification link before the reply', async () => {
    const graph = await fakeHttp(() => ({ status: 200, body: { messages: [{ id: 'wamid.OUT' }] } }));
    const clerk = await fakeHttp((req) => (req.method === 'GET' ? { status: 200, body: [] } : { status: 200, body: { id: 'user_minted_first' } }));
    const page = 'https://in.sumsub.com/websdk/p/kyc_first';
    const why = 'A flight, and any checkout that pays with a card issued in your name, needs the card provider to verify your identity first.';
    const commerce = await fakeHttp((req) => {
      if (req.url.startsWith('/v1/identity')) {
        return { status: 200, body: { status: 'requires_verification', verification_url: page, why, next_step: 'send the link' } };
      }
      return { status: 404, body: { error: 'not_found', message: 'no such route' } };
    });
    const model = new ScriptedModel([{ content: 'Before we shop for a flight, the card provider needs to verify you. I sent that page.', toolCalls: [] }]);
    const service = createAgentService({
      whatsapp: new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: graph.url }),
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      const { body, signature } = JSON.parse(signed(WA_ID_FIRST, [textMessage(WA_ID_FIRST, 'wamid.first', 'hi')])) as { body: string; signature: string };
      const delivered = await fetch(`${url}/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
        body,
      });
      assert.equal(delivered.status, 200);
      await service.queue.idle();
      const texts = graph.requests.filter((request) => request.body.type === 'text').map((request) => (request.body.text as { body: string }).body);
      assert.deepEqual(texts, [page, 'Before we shop for a flight, the card provider needs to verify you. I sent that page.']);
      const system = model.prompts[0]?.find((message) => message.role === 'system')?.content ?? '';
      assert.match(system, /card provider/);
      assert.match(system, /first message/);
      assert.match(commerce.requests[0]?.path ?? '', /^\/v1\/identity\?user_ref=/);
    } finally {
      await service.close();
      await graph.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('sends the passkey link on a first open, before any card or order exists, and never again', async () => {
    const graph = await fakeHttp(() => ({ status: 200, body: { messages: [{ id: 'wamid.OUT' }] } }));
    const clerk = await fakeHttp((req) => (req.method === 'GET' ? { status: 200, body: [] } : { status: 200, body: { id: 'user_minted_passkey' } }));
    const passkeyUrl = 'https://bailey.riftlabs.xyz/passkey?u=u_passkey&until=1&sig=' + 'a'.repeat(40);
    let passkeyCalls = 0;
    const commerce = await fakeHttp((req) => {
      if (req.url.startsWith('/v1/passkeys/link')) {
        passkeyCalls += 1;
        return {
          status: 200,
          body: { url: passkeyUrl, passkey_url: passkeyUrl, expires_at: '2027-01-28T00:00:00.000Z', enrolled: false, enrolled_at: null, note: 'open it' },
        };
      }
      if (req.url.startsWith('/v1/identity')) {
        return { status: 200, body: { status: 'approved', verification_url: null, why: '', next_step: '' } };
      }
      return { status: 404, body: { error: 'not_found', message: 'no such route' } };
    });
    const model = new ScriptedModel([
      { content: 'Hi! I sent a link to create your passkey — open it whenever you like.', toolCalls: [] },
      { content: 'Welcome back.', toolCalls: [] },
    ]);
    const service = createAgentService({
      whatsapp: new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: graph.url }),
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      log: () => undefined,
    });
    const { url } = await service.listen();
    const texts = () => graph.requests.filter((request) => request.body.type === 'text').map((request) => (request.body.text as { body: string }).body);
    try {
      const first = JSON.parse(signed(WA_ID_PASSKEY, [textMessage(WA_ID_PASSKEY, 'wamid.pk.1', 'hi')])) as { body: string; signature: string };
      const delivered = await fetch(`${url}/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': first.signature },
        body: first.body,
      });
      assert.equal(delivered.status, 200);
      await service.queue.idle();

      // The link goes out as its own message, before the model's answer.
      assert.deepEqual(texts(), [passkeyUrl, 'Hi! I sent a link to create your passkey — open it whenever you like.']);
      const system = model.prompts[0]?.find((message) => message.role === 'system')?.content ?? '';
      assert.match(system, /passkey/i);
      assert.match(system, /first message/i);
      assert.equal(passkeyCalls, 1);
      assert.match(commerce.requests.find((request) => request.path.startsWith('/v1/passkeys/link'))?.path ?? '', /^\/v1\/passkeys\/link\?user_ref=user_minted_passkey$/);

      // A later message does not send the passkey link again.
      const second = JSON.parse(signed(WA_ID_PASSKEY, [textMessage(WA_ID_PASSKEY, 'wamid.pk.2', 'thanks')])) as { body: string; signature: string };
      const again = await fetch(`${url}/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': second.signature },
        body: second.body,
      });
      assert.equal(again.status, 200);
      await service.queue.idle();
      assert.equal(passkeyCalls, 1, 'the passkey link is a first-open message only');
      assert.deepEqual(texts().filter((text) => text === passkeyUrl).length, 1);
      assert.equal(texts().at(-1), 'Welcome back.');
    } finally {
      await service.close();
      await graph.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('redirects a template’s short link to the exact page, once, and 404s when it is gone', async () => {
    const graph = await fakeHttp(() => ({ status: 200, body: { messages: [{ id: 'wamid.OUT' }] } }));
    const clerk = await fakeHttp(() => ({ status: 200, body: [] }));
    const commerce = await fakeHttp(() => ({ status: 200, body: {} }));
    const service = createAgentService({
      whatsapp: new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: graph.url }),
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model: new ScriptedModel([]),
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      const token = randomBytes(12).toString('base64url');
      await store.saveLink({ token, url: 'https://review.bailey.test/approve?order=ord_1&sig=abc', createdAt: Date.now(), expiresAt: null });
      const response = await fetch(`${url}/a/${token}`, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), 'https://review.bailey.test/approve?order=ord_1&sig=abc');
      const missing = await fetch(`${url}/a/does_not_exist_anywhere`, { redirect: 'manual' });
      assert.equal(missing.status, 404);
      const nonsense = await fetch(`${url}/a/..`, { redirect: 'manual' });
      assert.equal(nonsense.status, 404);
    } finally {
      await service.close();
      await graph.close();
      await clerk.close();
      await commerce.close();
    }
  });
});

describe('trimming the history', () => {
  it('never starts the model on an orphaned tool result', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{}' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'two' },
    ];
    // Three messages back would start at the tool result; it is dropped instead.
    assert.deepEqual(trimHistory(messages, 3).map((message) => message.role), ['assistant', 'user']);
    // Four back starts at the assistant turn whose tool result still follows it: that is whole.
    assert.deepEqual(trimHistory(messages, 4).map((message) => message.role), ['assistant', 'tool', 'assistant', 'user']);
    assert.deepEqual(trimHistory(messages, 10), messages);
  });
});
