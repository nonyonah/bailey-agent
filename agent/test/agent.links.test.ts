import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stripSentLinks, takeLinks } from '../src/agent/links.ts';

describe('the link policy', () => {
  it('lifts an approval link out of a buy result and marks the result link_sent', () => {
    const result = {
      order_id: 'ord_1',
      status: 'awaiting_user',
      approval_url: 'https://review.bailey.test/approve?order=ord_1&sig=abc',
      next_step: 'Send this approval link to the person.',
    };
    const { clean, links } = takeLinks(result);
    assert.deepEqual(links, [{ field: 'approval_url', url: 'https://review.bailey.test/approve?order=ord_1&sig=abc' }]);
    assert.deepEqual(clean, {
      order_id: 'ord_1',
      status: 'awaiting_user',
      next_step: 'Send this approval link to the person.',
      link_sent: true,
    });
    // The original object is left as the tool returned it.
    assert.equal(result.approval_url, 'https://review.bailey.test/approve?order=ord_1&sig=abc');
  });

  it('lifts a link nested inside the vault answer, and every link in a vault_status answer', () => {
    const nested = takeLinks({
      order_id: 'ord_2',
      vault: { status: 'needs_card', add_card_url: 'https://vault.bailey.test/card?session=s1' },
    });
    assert.deepEqual(nested.links, [{ field: 'add_card_url', url: 'https://vault.bailey.test/card?session=s1' }]);
    assert.deepEqual(nested.clean, {
      order_id: 'ord_2',
      vault: { status: 'needs_card', link_sent: true },
      link_sent: true,
    });

    const status = takeLinks({
      vault_id: 'usr_1',
      page_url: 'https://vault.bailey.test/page',
      limits_url: 'https://bailey.test/limits',
      page_error: null,
    });
    assert.deepEqual(status.links.map((link) => link.field), ['page_url', 'limits_url']);
    assert.deepEqual(status.clean, { vault_id: 'usr_1', page_error: null, link_sent: true });
  });

  it('leaves a product’s own page URL alone: it is data about the item, not a step to open', () => {
    const { clean, links } = takeLinks({
      items: [{ id: 'opencommerce:p_1@era.ca', title: 'Kindle', url: 'https://era.ca/p/kindle', price: { amount: '72.00', currency: 'USD' } }],
    });
    assert.deepEqual(links, []);
    assert.deepEqual(clean, {
      items: [{ id: 'opencommerce:p_1@era.ca', title: 'Kindle', url: 'https://era.ca/p/kindle', price: { amount: '72.00', currency: 'USD' } }],
    });
  });

  it('lifts the store’s own page handed over after a rejected card, beside the add-card link', () => {
    const { clean, links } = takeLinks({
      order_id: 'ord_3',
      status: 'awaiting_input',
      payment_declined: true,
      add_card_url: 'https://bailey.test/crossmint/card?u=u_1&until=1&sig=abc',
      handoff_url: 'https://shop.example.com/products/mug',
      next_step: 'The card was rejected.',
    });
    assert.deepEqual(links, [
      { field: 'add_card_url', url: 'https://bailey.test/crossmint/card?u=u_1&until=1&sig=abc' },
      { field: 'handoff_url', url: 'https://shop.example.com/products/mug' },
    ]);
    assert.deepEqual(clean, {
      order_id: 'ord_3',
      status: 'awaiting_input',
      payment_declined: true,
      next_step: 'The card was rejected.',
      link_sent: true,
    });
  });

  it('lifts a passkey link once even when the result names it as both url and passkey_url', () => {
    const url = 'https://bailey.riftlabs.xyz/passkey?u=u_1&until=1&sig=abc';
    const { clean, links } = takeLinks({ url, passkey_url: url, enrolled: false, expires_at: '2027-01-28T00:00:00.000Z' });
    assert.deepEqual(links, [{ field: 'passkey_url', url }]);
    assert.deepEqual(clean, { enrolled: false, expires_at: '2027-01-28T00:00:00.000Z', link_sent: true });
  });

  it('does not lift a link field that is empty, null or not a web address', () => {
    const { clean, links } = takeLinks({ approval_url: null, add_card_url: '', page_url: 'not a url' });
    assert.deepEqual(links, []);
    assert.deepEqual(clean, { approval_url: null, add_card_url: '', page_url: 'not a url' });
  });

  it('removes a link the model retyped from the words it is about to send', () => {
    const url = 'https://review.bailey.test/approve?order=ord_1&sig=abc';
    const text = `Done — I sent you the approval link to open and approve.\n\n${url}\n\nTell me once you have.`;
    const cleaned = stripSentLinks(text, [{ field: 'approval_url', url }]);
    assert.equal(cleaned.includes(url), false);
    assert.equal(cleaned, 'Done — I sent you the approval link to open and approve.\n\nTell me once you have.');
    // No links sent, nothing touched.
    assert.equal(stripSentLinks('Plain words', []), 'Plain words');
  });
});
