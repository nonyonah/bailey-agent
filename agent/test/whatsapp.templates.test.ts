import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATES,
  templateMessage,
  templateNames,
  templateSubmission,
} from '../src/whatsapp/templates.ts';
import { WINDOW_MS, windowClosesAt, windowOpen } from '../src/whatsapp/window.ts';

describe('the templates Meta has to approve', () => {
  it('has the seven utility templates and one marketing template the plan names', () => {
    assert.deepEqual(templateNames().sort(), [
      'add_card_link',
      'approval_link',
      'daily_briefing',
      'order_update',
      'payment_update',
      'repeat_grant_link',
      'stock_update',
      'transfer_instruction',
    ]);
    const marketing = templateNames().filter((name) => TEMPLATES[name].category === 'MARKETING');
    assert.deepEqual(marketing, ['daily_briefing']);
  });

  it('every template’s samples fill exactly the placeholders in its body', () => {
    for (const name of templateNames()) {
      const definition = TEMPLATES[name];
      const placeholders = [...definition.body.matchAll(/\{\{(\d+)\}\}/g)].map((match) => Number(match[1]));
      const highest = Math.max(0, ...placeholders);
      assert.equal(definition.samples.length, highest, `${name} samples vs placeholders`);
      assert.equal(new Set(placeholders).size, highest, `${name} uses each placeholder exactly once`);
    }
  });

  it('fills a link template with its values and the token behind the button', () => {
    const message = templateMessage({
      name: 'approval_link',
      values: ['Chowdeck', '2 × AA batteries', '₦4,200', '14:30'],
      linkToken: 'tok_abcdefgh12',
    });
    assert.deepEqual(message, {
      name: 'approval_link',
      language: 'en_US',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Chowdeck' },
            { type: 'text', text: '2 × AA batteries' },
            { type: 'text', text: '₦4,200' },
            { type: 'text', text: '14:30' },
          ],
        },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'tok_abcdefgh12' }] },
      ],
    });
  });

  it('refuses a template with the wrong number of values, an empty one, or no token for a link button', () => {
    assert.throws(() => templateMessage({ name: 'approval_link', values: ['Chowdeck'], linkToken: 'tok_abcdefgh12' }), /takes 4 values/);
    assert.throws(
      () => templateMessage({ name: 'order_update', values: ['#A1', ' ', 'Delivery PIN 4821'] }),
      /empty value/,
    );
    assert.throws(
      () => templateMessage({ name: 'add_card_link', values: ['Chowdeck'] }),
      /needs a link token/,
    );
    // A template without a button takes no token and sends no button component.
    const plain = templateMessage({ name: 'payment_update', values: ['#A1B2C3', 'the card was declined'], linkToken: 'tok_abcdefgh12' });
    assert.equal((plain.components ?? []).length, 1);
  });

  it('points the URL button at this service’s short redirect when submitting to Meta', () => {
    const submission = templateSubmission('approval_link', 'https://wa.bailey.test/');
    assert.equal(submission.category, 'UTILITY');
    const buttons = (submission.components as Array<{ type: string; buttons?: Array<{ url: string }> }>).find(
      (component) => component.type === 'BUTTONS',
    );
    assert.equal(buttons?.buttons?.[0]?.url, 'https://wa.bailey.test/a/{{1}}');
    const body = (submission.components as Array<{ type: string; example?: { body_text: string[][] } }>)[0];
    assert.equal(body?.type, 'BODY');
    assert.equal(body?.example?.body_text?.[0]?.length, 4);
    assert.throws(() => templateSubmission('approval_link', ''), /AGENT_PUBLIC_URL/);
  });
});

describe('the 24-hour window', () => {
  it('is open only while the person wrote in the last 24 hours', () => {
    const now = 1_000_000_000_000;
    assert.equal(windowOpen(null, now), false);
    assert.equal(windowOpen(undefined, now), false);
    assert.equal(windowOpen(now - WINDOW_MS + 1, now), true);
    assert.equal(windowOpen(now - WINDOW_MS, now), false);
    assert.equal(windowOpen(now - WINDOW_MS - 1, now), false);
    assert.equal(windowClosesAt(now), now + WINDOW_MS);
    assert.equal(windowClosesAt(null), null);
  });
});
