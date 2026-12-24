import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { splitText, WhatsAppClient, TEXT_LIMIT } from '../src/whatsapp/client.ts';

interface Captured {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

async function fakeGraph(
  reply: { status?: number; body?: unknown } = {},
): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>),
      });
      const status = reply.status ?? 200;
      const body = reply.body ?? { messaging_product: 'whatsapp', messages: [{ id: 'wamid.OUT' }] };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function clientFor(url: string): WhatsAppClient {
  return new WhatsAppClient({ phoneNumberId: '1234567890', accessToken: 'token-abc', apiVersion: 'v22.0', graphUrl: url });
}

describe('the Cloud API sender', () => {
  it('sends a text message to the number with the bearer token and returns its id', async () => {
    const graph = await fakeGraph();
    try {
      const id = await clientFor(graph.url).sendText('2348012345678', 'Two packs of AA batteries is ₦4,200.');
      assert.equal(id, 'wamid.OUT');
      assert.equal(graph.requests.length, 1);
      const sent = graph.requests[0] as Captured;
      assert.equal(sent.path, '/v22.0/1234567890/messages');
      assert.equal(sent.authorization, 'Bearer token-abc');
      assert.deepEqual(sent.body, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '2348012345678',
        type: 'text',
        text: { preview_url: false, body: 'Two packs of AA batteries is ₦4,200.' },
      });
    } finally {
      await graph.close();
    }
  });

  it('sends a template, and marks the person’s message read with a typing bubble', async () => {
    const graph = await fakeGraph();
    try {
      const client = clientFor(graph.url);
      await client.sendTemplate('2348012345678', {
        name: 'approval_link',
        language: 'en_US',
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Chowdeck' }] }],
      });
      await client.typing('wamid.IN');
      await client.markRead('wamid.IN');
      assert.deepEqual(graph.requests[0]?.body, {
        messaging_product: 'whatsapp',
        to: '2348012345678',
        type: 'template',
        template: {
          name: 'approval_link',
          language: { code: 'en_US' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: 'Chowdeck' }] }],
        },
      });
      assert.deepEqual(graph.requests[1]?.body, {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.IN',
        typing_indicator: { type: 'text' },
      });
      assert.deepEqual(graph.requests[2]?.body, { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN' });
    } finally {
      await graph.close();
    }
  });

  it('says Meta’s own words when it refuses a message', async () => {
    const graph = await fakeGraph({
      status: 400,
      body: { error: { message: 'Message failed to send because more than 24 hours have passed since the customer last replied', code: 131047 } },
    });
    try {
      await assert.rejects(
        () => clientFor(graph.url).sendText('2348012345678', 'hello'),
        /WhatsApp refused the message \(400 131047\): .*24 hours have passed/,
      );
    } finally {
      await graph.close();
    }
  });
});

describe('splitting a long answer', () => {
  it('keeps a short message whole and a blank one out', () => {
    assert.deepEqual(splitText('hello there'), ['hello there']);
    assert.deepEqual(splitText('   '), []);
  });

  it('breaks a long message at a line or sentence, never past the limit', () => {
    const paragraph = 'This is a sentence about the order. '.repeat(120);
    const parts = splitText(paragraph);
    assert.ok(parts.length > 1);
    for (const part of parts) {
      assert.ok(part.length <= TEXT_LIMIT, `a part is ${part.length} characters`);
      assert.ok(part.trim() !== '');
    }
    assert.equal(parts.join(' ').replace(/\s+/g, ' ').trim(), paragraph.replace(/\s+/g, ' ').trim());
  });

  it('hard-splits a single unbroken run longer than the limit', () => {
    const parts = splitText('x'.repeat(TEXT_LIMIT * 2 + 5));
    assert.equal(parts.length, 3);
    assert.equal(parts.join('').length, TEXT_LIMIT * 2 + 5);
  });
});
