import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { parsePhotonInbound, photonAlias, verifyPhotonSignature } from '../src/photon/webhook.ts';

const KEY = Buffer.from('test-signing-key-0123456789abcdef');
const SECRET = `whsec_${KEY.toString('base64')}`;
const NOW = Date.parse('2026-12-28T16:00:00Z');

function sign(body: string, id: string, timestamp: number, key: Buffer = KEY): string {
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

function event(overrides: { content?: unknown; sentBy?: unknown; platform?: string; id?: string } = {}): Record<string, unknown> {
  return {
    apiVersion: '2026-07-01',
    id: 'pho_evt_1',
    type: 'message.received',
    timestamp: '2026-12-28T16:00:00Z',
    data: {
      projectId: 'pho_prj_test',
      object: {
        id: overrides.id ?? 'pho_msg_1',
        platform: overrides.platform ?? 'imessage',
        space: { id: 'pho_spc_1', kind: 'direct' },
        sentBy: overrides.sentBy ?? { id: 'pho_usr_person', handle: '+14155550123', kind: 'human', displayName: 'Sam' },
        receivedBy: { id: 'pho_usr_agent', handle: '+14155550188', kind: 'agent' },
        content: overrides.content ?? { type: 'text', format: 'plain', text: 'how much is the mug?' },
        timestamps: { receivedAt: '2026-12-28T15:59:58Z' },
        createdAt: '2026-12-28T15:59:58Z',
      },
    },
  };
}

describe('a Photon webhook delivery', () => {
  it('accepts only a body signed with the destination secret and a fresh timestamp', () => {
    const body = JSON.stringify(event());
    const timestamp = Math.floor(NOW / 1000);
    const headers = { id: 'pho_evt_1', timestamp: String(timestamp), signature: sign(body, 'pho_evt_1', timestamp) };
    assert.equal(verifyPhotonSignature(body, headers, SECRET, NOW), true);
    // A body changed after signing is refused.
    assert.equal(verifyPhotonSignature(body.replace('mug', 'car'), headers, SECRET, NOW), false);
    // The wrong secret is refused.
    assert.equal(verifyPhotonSignature(body, headers, `whsec_${Buffer.from('another-key-0123456789abcdef').toString('base64')}`, NOW), false);
    // A delivery older than five minutes is refused, and so is one from the future.
    assert.equal(verifyPhotonSignature(body, headers, SECRET, NOW + 301_000), false);
    assert.equal(verifyPhotonSignature(body, headers, SECRET, NOW - 301_000), false);
    // Missing or malformed headers are a refusal, never a pass.
    assert.equal(verifyPhotonSignature(body, { id: undefined, timestamp: String(timestamp), signature: headers.signature }, SECRET, NOW), false);
    assert.equal(verifyPhotonSignature(body, { id: 'pho_evt_1', timestamp: 'soon', signature: headers.signature }, SECRET, NOW), false);
    assert.equal(verifyPhotonSignature(body, { id: 'pho_evt_1', timestamp: String(timestamp), signature: 'v1,not-base64!!' }, SECRET, NOW), false);
    assert.equal(verifyPhotonSignature(body, headers, '', NOW), false);
  });

  it('accepts a delivery signed with either key while the secret is being rotated', () => {
    const body = JSON.stringify(event());
    const timestamp = Math.floor(NOW / 1000);
    const oldKey = Buffer.from('old-signing-key-0123456789abcdef');
    const signature = `${sign(body, 'pho_evt_1', timestamp, oldKey)} ${sign(body, 'pho_evt_1', timestamp)}`;
    assert.equal(verifyPhotonSignature(body, { id: 'pho_evt_1', timestamp: String(timestamp), signature }, SECRET, NOW), true);
  });
});

describe('what a Photon event says a person wrote', () => {
  it('reads a text message into the person, the conversation and the words', () => {
    const inbound = parsePhotonInbound(event(), 'pho_evt_1', NOW);
    assert.equal(inbound.length, 1);
    const message = inbound[0]!;
    assert.equal(message.id, 'pho_msg_1');
    assert.equal(message.eventId, 'pho_evt_1');
    assert.equal(message.platform, 'imessage');
    assert.equal(message.spaceId, 'pho_spc_1');
    assert.equal(message.senderId, 'pho_usr_agent');
    assert.equal(message.from, '+14155550123');
    assert.equal(message.name, 'Sam');
    assert.equal(message.type, 'text');
    assert.equal(message.text, 'how much is the mug?');
    assert.equal(message.receivedAt, Date.parse('2026-12-28T15:59:58Z'));
    assert.equal(photonAlias(message), 'photon:imessage:+14155550123');
  });

  it('joins the text parts of a group message and keeps a reaction as a non-text message', () => {
    const group = parsePhotonInbound(
      event({ content: { type: 'group', parts: [{ type: 'text', text: 'first' }, { type: 'attachment', attachmentId: 'pho_att_1' }, { type: 'text', text: 'second' }] } }),
    );
    assert.equal(group[0]?.type, 'group');
    assert.equal(group[0]?.text, 'first\nsecond');
    const reaction = parsePhotonInbound(event({ content: { type: 'reaction', kind: 'native', reaction: 'love' } }));
    assert.equal(reaction[0]?.type, 'reaction');
    assert.equal(reaction[0]?.text, null);
  });

  it('ignores our own outbound messages, other events and anything without a conversation', () => {
    assert.deepEqual(parsePhotonInbound(event({ sentBy: { id: 'pho_usr_agent', handle: '+14155550188', kind: 'agent' } })), []);
    assert.deepEqual(parsePhotonInbound({ ...event(), type: 'message.delivered' }), []);
    assert.deepEqual(parsePhotonInbound({ ...event(), data: { object: { id: 'pho_msg_2', content: { type: 'text', text: 'hi' } } } }), []);
    assert.deepEqual(parsePhotonInbound(null), []);
  });

  it('names a WhatsApp person by their platform so the same number is one account per channel', () => {
    const whatsapp = parsePhotonInbound(event({ platform: 'whatsapp' }));
    assert.equal(whatsapp[0]?.platform, 'whatsapp');
    assert.equal(photonAlias(whatsapp[0]!), 'photon:whatsapp:+14155550123');
  });
});
