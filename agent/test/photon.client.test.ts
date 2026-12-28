import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PhotonClient } from '../src/photon/client.ts';

interface Captured {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown> | null;
}

async function fakePhoton(handler: (req: Captured) => { status?: number; body?: unknown; headers?: Record<string, string> }): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
      const captured: Captured = {
        method: req.method ?? 'GET',
        path: req.url ?? '',
        headers: req.headers,
        body: raw === '' ? null : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(captured);
      const answer = handler(captured);
      res.writeHead(answer.status ?? 202, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
      res.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('the Photon client', () => {
  it('sends a text into the Space as the agent user, with the project key and an idempotency key', async () => {
    const photon = await fakePhoton(() => ({ status: 202, body: { id: 'pho_msg_out_1' } }));
    try {
      const client = new PhotonClient({ projectId: 'pho_prj_test', apiKey: 'pho_sk_test_key_0123456789', apiBase: `${photon.url}/v1` });
      const id = await client.sendText({
        spaceId: 'pho_spc_1',
        senderId: 'pho_usr_agent',
        text: 'It is $19.',
        idempotencyKey: 'reply-pho_msg_1-0',
      });
      assert.equal(id, 'pho_msg_out_1');
      const sent = photon.requests[0]!;
      assert.equal(sent.method, 'POST');
      assert.equal(sent.path, '/v1/projects/pho_prj_test/messages');
      assert.equal(sent.headers.authorization, 'Bearer pho_sk_test_key_0123456789');
      assert.equal(sent.headers['photon-version'], '2026-07-01');
      assert.equal(sent.headers['idempotency-key'], 'reply-pho_msg_1-0');
      assert.deepEqual(sent.body, {
        spaceId: 'pho_spc_1',
        senderId: 'pho_usr_agent',
        content: { type: 'text', format: 'plain', text: 'It is $19.' },
      });
    } finally {
      await photon.close();
    }
  });

  it('starts a typing signal and reads the message id from Location when the body has none', async () => {
    const photon = await fakePhoton((req) =>
      req.body?.content !== null && (req.body?.content as { type?: string })?.type === 'typing'
        ? { status: 202, body: {} }
        : { status: 202, body: {}, headers: { location: '/v1/projects/pho_prj_test/messages/pho_msg_out_2' } },
    );
    try {
      const client = new PhotonClient({ projectId: 'pho_prj_test', apiKey: 'pho_sk_test_key_0123456789', apiBase: `${photon.url}/v1` });
      await client.typing({ spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', active: true });
      assert.deepEqual(photon.requests[0]?.body, {
        spaceId: 'pho_spc_1',
        senderId: 'pho_usr_agent',
        content: { type: 'typing', active: true },
      });
      const id = await client.sendText({ spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', text: 'hello' });
      assert.equal(id, 'pho_msg_out_2');
    } finally {
      await photon.close();
    }
  });

  it('assigns a shared line to a person and returns the number they must text', async () => {
    const photon = await fakePhoton(() => ({
      status: 201,
      body: { id: 'pho_asg_1', handle: '+14155550123', assignedPhoneNumber: '+14155550188', optIn: { state: 'pending' } },
    }));
    try {
      const client = new PhotonClient({ projectId: 'pho_prj_test', apiKey: 'pho_sk_test_key_0123456789', apiBase: `${photon.url}/v1` });
      const assignment = await client.assign('imessage', '+14155550123', 'assign-sam-1');
      assert.equal(assignment.id, 'pho_asg_1');
      assert.equal(assignment.assignedPhoneNumber, '+14155550188');
      assert.equal(assignment.optIn?.state, 'pending');
      const call = photon.requests[0]!;
      assert.equal(call.path, '/v1/projects/pho_prj_test/platforms/imessage/assignments');
      assert.equal(call.headers['idempotency-key'], 'assign-sam-1');
      assert.deepEqual(call.body, { handle: '+14155550123' });
    } finally {
      await photon.close();
    }
  });

  it('registers a webhook destination for message.received and returns the signing secret once', async () => {
    const photon = await fakePhoton(() => ({
      status: 201,
      body: { id: 'pho_wh_1', url: 'https://agent.test/photon/webhook', signingSecret: 'whsec_abc' },
    }));
    try {
      const client = new PhotonClient({ projectId: 'pho_prj_test', apiKey: 'pho_sk_test_key_0123456789', apiBase: `${photon.url}/v1` });
      const destination = await client.createWebhookDestination({ url: 'https://agent.test/photon/webhook', name: 'bailey' });
      assert.equal(destination.id, 'pho_wh_1');
      assert.equal(destination.signingSecret, 'whsec_abc');
      assert.deepEqual(photon.requests[0]?.body, {
        apiVersion: '2026-07-01',
        enabledEvents: ['message.received'],
        name: 'bailey',
        url: 'https://agent.test/photon/webhook',
      });
    } finally {
      await photon.close();
    }
  });

  it('says what Photon refused in its own words', async () => {
    const photon = await fakePhoton(() => ({
      status: 422,
      body: { type: 'https://photon.codes/docs/problems/validation-failed', code: 'VALIDATION_FAILED', title: 'Request Validation Failed', detail: 'handle must be E.164' },
    }));
    try {
      const client = new PhotonClient({ projectId: 'pho_prj_test', apiKey: 'pho_sk_test_key_0123456789', apiBase: `${photon.url}/v1` });
      await assert.rejects(
        () => client.assign('imessage', 'sam', 'assign-1'),
        /Photon refused the request \(422 VALIDATION_FAILED\): handle must be E\.164/,
      );
    } finally {
      await photon.close();
    }
  });
});
