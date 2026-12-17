/**
 * The words a person chooses a payment with.
 *
 * `handoff` and `browser` are our words, not theirs: a customer decides between
 * paying in the app themselves and handing the card to Bailey. These tests hold
 * the copy to that — no code name in a sentence a person reads, no question when
 * there is nothing to choose, and nothing offered that the store cannot do.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { merchantLabel, paymentModeChoices, paymentModeStatement, paymentModesLine } from '../src/core/paymentmodes.ts';

describe('payment modes as a person reads them', async () => {
  it('names the store the way a person says it, not by its id', () => {
    assert.equal(merchantLabel('chowdeck'), 'Chowdeck');
    assert.equal(merchantLabel('jumia'), 'Jumia');
    assert.equal(merchantLabel('konga'), 'Konga');
    assert.equal(merchantLabel('some-shop'), 'Some-shop');
    assert.equal(merchantLabel(''), 'the store');
  });

  it('names each choice by who pays, and keeps our words out of the copy', () => {
    const choices = paymentModeChoices('chowdeck', ['handoff', 'browser']);
    assert.deepEqual(choices.map((choice) => choice.name), ['Pay in the app', 'Bailey pays']);
    assert.deepEqual(choices.map((choice) => choice.who_pays), ['you', 'Bailey']);
    for (const choice of choices) {
      const said = `${choice.name} ${choice.one_liner} ${choice.you_need} ${choice.how_it_ends}`;
      assert.ok(!/handoff|browser/i.test(said), `a code word leaked: ${said}`);
    }
  });

  it('offers only what the store can actually do', () => {
    assert.deepEqual(paymentModeChoices('konga', ['handoff']).map((choice) => choice.mode), ['handoff']);
    assert.deepEqual(paymentModeChoices('konga', ['browser']).map((choice) => choice.name), ['Bailey pays']);
    assert.deepEqual(paymentModeChoices('konga', []), []);
  });

  it('asks a question only when there is something to choose', () => {
    const both = paymentModesLine('chowdeck', ['handoff', 'browser']);
    assert.match(both, /Chowdeck takes payment two ways/);
    assert.match(both, /\*\*Pay in the app\*\*/);
    assert.match(both, /\*\*Bailey pays\*\*/);
    assert.match(both, /Which one\?$/);

    const onlyHandoff = paymentModesLine('konga', ['handoff']);
    assert.ok(!onlyHandoff.includes('Which one?'));
    assert.match(onlyHandoff, /you pay in the app yourself/);

    const onlyBrowser = paymentModesLine('konga', ['browser']);
    assert.match(onlyBrowser, /Bailey pays/);
    assert.ok(!onlyBrowser.includes('Which one?'));

    assert.match(paymentModesLine('konga', []), /no way to pay/);
  });
});

describe('which mode is in force', async () => {
  it('says it plainly, naming the store and who pays', () => {
    assert.equal(
      paymentModeStatement('chowdeck', 'handoff'),
      "You are paying in Chowdeck's own app — from your wallet, or the card you already keep there.",
    );
    const browser = paymentModeStatement('chowdeck', 'browser');
    assert.match(browser, /^Bailey is paying Chowdeck with the card in your vault/);
    assert.match(browser, /approve once with your passkey/);
  });

  it('keeps the code names out of it, which is the whole point of saying it again', () => {
    for (const mode of ['handoff', 'browser'] as const) {
      assert.ok(!/handoff|browser/i.test(paymentModeStatement('konga', mode)));
    }
  });
});
