import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommerceClient } from '../../commerce/src/sdk/client.ts';
import type { ChatCompleter, ChatMessage, LlmTool, ModelReply } from '../src/agent/llm.ts';
import { ClerkPeople, People } from '../src/identity.ts';
import { PhotonClient } from '../src/photon/client.ts';
import { createAgentService } from '../src/server.ts';
import { AgentStore } from '../src/store.ts';

const KEY = Buffer.from('test-signing-key-0123456789abcdef');
const SECRET = `whsec_${KEY.toString('base64')}`;
const PROJECT_ID = 'pho_prj_test';
const API_KEY = 'pho_sk_test_key_0123456789';
const HANDLE = '+14155550123';
const ALIAS = `photon:imessage:${HANDLE}`;

interface Captured {
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

async function fakeHttp(handler: (req: { method: string; url: string; body: Record<string, unknown> | null; headers: Record<string, string | string[] | undefined> }) => { status?: number; body: unknown }): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
      const body = raw === '' ? null : (JSON.parse(raw) as Record<string, unknown>);
      requests.push({ path: req.url ?? '', headers: req.headers, body: body ?? {} });
      const answer = handler({ method: req.method ?? 'GET', url: req.url ?? '', body, headers: req.headers });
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

function photonEvent(id: string, text: string, content?: unknown, space: unknown = { id: 'pho_spc_1', kind: 'direct' }): Record<string, unknown> {
  return {
    apiVersion: '2026-07-01',
    id: `pho_evt_${id}`,
    type: 'message.received',
    timestamp: new Date().toISOString(),
    data: {
      projectId: PROJECT_ID,
      object: {
        id,
        platform: 'imessage',
        space,
        sentBy: { id: 'pho_usr_person', handle: HANDLE, kind: 'human', displayName: 'Sam' },
        receivedBy: { id: 'pho_usr_agent', handle: '+14155550188', kind: 'agent' },
        content: content ?? { type: 'text', format: 'plain', text },
        timestamps: { receivedAt: new Date().toISOString() },
      },
    },
  };
}

function delivery(payload: unknown, eventId: string, timestamp = Math.floor(Date.now() / 1000), key: Buffer = KEY): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(payload);
  const signature = `v1,${createHmac('sha256', key).update(`${eventId}.${timestamp}.${body}`).digest('base64')}`;
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': eventId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': signature,
    },
  };
}

let directory = '';
let store: AgentStore;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-agent-photon-'));
  store = await AgentStore.open(path.join(directory, 'agent.db'));
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('the Photon door, end to end', () => {
  it('answers a signed iMessage through the model and the commerce API, and ignores a redelivery', async () => {
    const photon = await fakeHttp(() => ({ status: 202, body: { id: 'pho_msg_out_1' } }));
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
            items: [{ id: 'crossmint:https://shop.test/mug', merchant: 'crossmint', title: 'Mug', price: { amount: '19.00', currency: 'USD' }, image: '', url: 'https://shop.test/mug' }],
          },
        };
      }
      return { status: 404, body: { error: 'not_found', message: 'no such route' } };
    });
    const model = new ScriptedModel([
      { content: '', toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"query":"mug"}' }] },
      { content: 'I found a mug for $19. Want me to quote it?', toolCalls: [] },
    ]);
    const service = createAgentService({
      photon: {
        client: new PhotonClient({ projectId: PROJECT_ID, apiKey: API_KEY, apiBase: `${photon.url}/v1` }),
        webhookSecret: SECRET,
        senderId: 'pho_usr_agent',
      },
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      // A body that is not signed by Photon is refused before anything reads it.
      const forged = delivery(photonEvent('pho_msg_1', 'hi'), 'pho_evt_1', Math.floor(Date.now() / 1000), Buffer.from('wrong-key-0123456789abcdef'));
      const refused = await fetch(`${url}/photon/webhook`, { method: 'POST', headers: forged.headers, body: forged.body });
      assert.equal(refused.status, 400);
      assert.equal(photon.requests.length, 0);

      const { body, headers } = delivery(photonEvent('pho_msg_1', 'how much is the mug?'), 'pho_evt_1');
      const delivered = await fetch(`${url}/photon/webhook`, { method: 'POST', headers, body });
      assert.equal(delivered.status, 200);
      assert.deepEqual(await delivered.json(), { ok: true });
      await service.queue.idle();

      // The typing signal, then the answer, both in the person's Space as our agent.
      assert.equal(photon.requests[0]?.path, `/v1/projects/${PROJECT_ID}/messages`);
      assert.equal(photon.requests[0]?.headers.authorization, `Bearer ${API_KEY}`);
      assert.deepEqual(photon.requests[0]?.body, {
        spaceId: 'pho_spc_1',
        senderId: 'pho_usr_agent',
        content: { type: 'typing', active: true },
      });
      assert.deepEqual(photon.requests[1]?.body, {
        spaceId: 'pho_spc_1',
        senderId: 'pho_usr_agent',
        content: { type: 'text', format: 'plain', text: 'I found a mug for $19. Want me to quote it?' },
      });
      assert.equal(photon.requests[1]?.headers['idempotency-key'], 'reply-pho_msg_1-0');

      // The person is a Clerk user filed under the Photon alias, with their phone when it is one.
      const minted = clerk.requests.find((request) => request.path === '/users' && request.body.external_id !== undefined);
      assert.deepEqual(minted?.body, { external_id: ALIAS, phone_number: [HANDLE] });
      assert.equal(commerce.requests.find((request) => request.path === '/v1/search')?.body.user_ref, 'user_minted_1');
      assert.equal(await store.identity(ALIAS), 'user_minted_1');
      const session = await store.session(ALIAS);
      assert.equal(session.messages.length, 4);
      assert.equal(session.messages[0]?.role, 'user');
      // The model was told which surface it is on.
      assert.match(String(model.prompts[0]?.[0]?.content), /talking to one person on iMessage/);

      // Photon redelivers the same message id: nothing more is said.
      const before = photon.requests.length;
      const again = await fetch(`${url}/photon/webhook`, { method: 'POST', headers, body });
      assert.equal(again.status, 200);
      await service.queue.idle();
      assert.equal(photon.requests.length, before);

      // The health check names the channel that is on, and WhatsApp is not.
      const health = (await (await fetch(`${url}/healthz`)).json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.deepEqual(health.channels, ['photon']);
      assert.equal((await fetch(`${url}/whatsapp/webhook`)).status, 404);
    } finally {
      await service.close();
      await photon.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('ignores a reaction and answers nothing at all, with no model turn', async () => {
    const photon = await fakeHttp(() => ({ status: 202, body: { id: 'pho_msg_out_2' } }));
    const clerk = await fakeHttp((req) => (req.method === 'GET' ? { status: 200, body: [] } : { status: 200, body: { id: 'user_minted_2' } }));
    const commerce = await fakeHttp(() => ({ status: 404, body: { error: 'not_found', message: 'no such route' } }));
    const model = new ScriptedModel([]);
    const service = createAgentService({
      photon: {
        client: new PhotonClient({ projectId: PROJECT_ID, apiKey: API_KEY, apiBase: `${photon.url}/v1` }),
        webhookSecret: SECRET,
        senderId: 'pho_usr_agent',
      },
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      const { body, headers } = delivery(photonEvent('pho_msg_2', '', { type: 'reaction', kind: 'native', reaction: 'love' }), 'pho_evt_2');
      const delivered = await fetch(`${url}/photon/webhook`, { method: 'POST', headers, body });
      assert.equal(delivered.status, 200);
      await service.queue.idle();
      assert.equal(model.prompts.length, 0);
      assert.equal(photon.requests.length, 0, 'a reaction gets no reply and no typing signal');
      assert.equal(clerk.requests.length, 0, 'and mints no identity');
    } finally {
      await service.close();
      await photon.close();
      await clerk.close();
      await commerce.close();
    }
  });

  it('ignores a group Space and an event for another project: no turn, no reply, no link', async () => {
    const photon = await fakeHttp(() => ({ status: 202, body: { id: 'pho_msg_out_3' } }));
    const clerk = await fakeHttp((req) => (req.method === 'GET' ? { status: 200, body: [] } : { status: 200, body: { id: 'user_minted_3' } }));
    const commerce = await fakeHttp(() => ({ status: 404, body: { error: 'not_found', message: 'no such route' } }));
    const model = new ScriptedModel([]);
    const service = createAgentService({
      photon: {
        client: new PhotonClient({ projectId: PROJECT_ID, apiKey: API_KEY, apiBase: `${photon.url}/v1` }),
        webhookSecret: SECRET,
        senderId: 'pho_usr_agent',
      },
      store,
      people: new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.url }) }),
      model,
      commerce: new CommerceClient({ baseUrl: commerce.url, apiKey: 'x'.repeat(24), client: 'bailey' }),
      log: () => undefined,
    });
    const { url } = await service.listen();
    try {
      const group = delivery(
        photonEvent('pho_msg_3', 'what is the total?', undefined, { id: 'pho_spc_group', kind: 'group' }),
        'pho_evt_3',
      );
      const groupDelivered = await fetch(`${url}/photon/webhook`, { method: 'POST', headers: group.headers, body: group.body });
      assert.equal(groupDelivered.status, 200);
      const otherProject = photonEvent('pho_msg_4', 'hello');
      (otherProject.data as { projectId: string }).projectId = 'pho_prj_someone_else';
      const foreign = delivery(otherProject, 'pho_evt_4');
      const foreignDelivered = await fetch(`${url}/photon/webhook`, { method: 'POST', headers: foreign.headers, body: foreign.body });
      assert.equal(foreignDelivered.status, 200);
      // An event addressed to another agent user in the same project is not ours.
      const otherAgent = photonEvent('pho_msg_5', 'hello');
      ((otherAgent.data as { object: { receivedBy: { id: string } } }).object.receivedBy.id) = 'pho_usr_someone_else';
      const foreignAgent = delivery(otherAgent, 'pho_evt_5');
      const foreignAgentDelivered = await fetch(`${url}/photon/webhook`, { method: 'POST', headers: foreignAgent.headers, body: foreignAgent.body });
      assert.equal(foreignAgentDelivered.status, 200);
      await service.queue.idle();
      assert.equal(model.prompts.length, 0, 'none of the events reached the model');
      assert.equal(photon.requests.length, 0, 'nothing was sent into the group Space, the foreign project or the other agent');
      assert.equal(clerk.requests.length, 0);
    } finally {
      await service.close();
      await photon.close();
      await clerk.close();
      await commerce.close();
    }
  });
});
