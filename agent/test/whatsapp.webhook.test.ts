import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { parseInbound, verifyChallenge, verifySignature } from '../src/whatsapp/webhook.ts';

const SECRET = 'test-app-secret';
const VERIFY = 'verify-token-1234567890';

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function payload(messages: unknown[], contacts: unknown[] = [{ profile: { name: 'Nonso' }, wa_id: '2348012345678' }]): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba_1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', contacts, messages } }] }],
  });
}

describe('the X-Hub-Signature-256 header', () => {
  it('accepts the body Meta signed and refuses a single changed byte', () => {
    const body = payload([{ from: '2348012345678', id: 'wamid.1', timestamp: '1766400000', type: 'text', text: { body: 'hi' } }]);
    assert.equal(verifySignature(body, sign(body), SECRET), true);
    assert.equal(verifySignature(`${body} `, sign(body), SECRET), false);
    assert.equal(verifySignature(body, sign(body, 'another-secret'), SECRET), false);
  });

  it('refuses a missing, malformed or wrongly prefixed header', () => {
    const body = '{}';
    assert.equal(verifySignature(body, undefined, SECRET), false);
    assert.equal(verifySignature(body, '', SECRET), false);
    assert.equal(verifySignature(body, 'sha1=abc', SECRET), false);
    assert.equal(verifySignature(body, sign(body).slice('sha256='.length), SECRET), false);
    assert.equal(verifySignature(body, sign(body), ''), false);
  });
});

describe('the webhook subscription challenge', () => {
  it('echoes the challenge only when the verify token matches', () => {
    const query = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '12345' });
    assert.equal(verifyChallenge(query, VERIFY), '12345');
    const wrong = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '12345' });
    assert.equal(verifyChallenge(wrong, VERIFY), null);
    const missing = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.challenge': '12345' });
    assert.equal(verifyChallenge(missing, VERIFY), null);
  });
});

describe('what a webhook body says', () => {
  it('reads a text message with its sender, name, id and time', () => {
    const body = payload([
      { from: '2348012345678', id: 'wamid.ABC', timestamp: '1766400000', type: 'text', text: { body: 'two packs of AA batteries' } },
    ]);
    const messages = parseInbound(JSON.parse(body));
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], {
      id: 'wamid.ABC',
      from: '2348012345678',
      name: 'Nonso',
      receivedAt: 1766400000 * 1000,
      type: 'text',
      text: 'two packs of AA batteries',
    });
  });

  it('ignores delivery statuses and reads the words a quick reply carries', () => {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba_1',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            statuses: [{ id: 'wamid.1', status: 'delivered', recipient_id: '2348012345678' }],
            messages: [
              { from: '2348012345678', id: 'wamid.2', timestamp: '1766400001', type: 'button', button: { text: 'Yes, buy it', payload: 'yes' } },
              { from: '2348012345678', id: 'wamid.3', timestamp: '1766400002', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'first', title: 'The first one' } } },
              { from: '2348012345678', id: 'wamid.4', timestamp: '1766400003', type: 'image', image: { id: 'media_1', mime_type: 'image/jpeg' } },
            ],
          },
        }],
      }],
    });
    const messages = parseInbound(JSON.parse(body));
    assert.deepEqual(messages.map((message) => [message.id, message.type, message.text]), [
      ['wamid.2', 'button', 'Yes, buy it'],
      ['wamid.3', 'interactive', 'The first one'],
      ['wamid.4', 'image', null],
    ]);
  });

  it('survives a body that is not a webhook at all', () => {
    assert.deepEqual(parseInbound(null), []);
    assert.deepEqual(parseInbound({ entry: 'nope' }), []);
    assert.deepEqual(parseInbound({ entry: [{ changes: [{ value: { messages: [{ from: '2348012345678' }] } }] }] }), []);
  });
});
