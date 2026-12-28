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
    assert.deepEqual(choices.map((choice) => choice.name), ['Pay from your wallet in the app', 'Pay by card at checkout']);
    assert.deepEqual(choices.map((choice) => choice.who_pays), ['you', 'Bailey']);
    for (const choice of choices) {
      const said = `${choice.name} ${choice.one_liner} ${choice.you_need} ${choice.how_it_ends}`;
      assert.ok(!/handoff|browser/i.test(said), `a code word leaked: ${said}`);
    }
  });

  it('says a cinema is paid on its own page, never from a wallet or a PIN in an app', () => {
    const statement = paymentModeStatement('cinema', 'handoff');
    assert.match(statement, /cinema/);
    assert.match(statement, /own payment page/);
    assert.match(statement, /by card/);
    assert.match(statement, /bank transfer/);
    assert.doesNotMatch(statement, /PIN|wallet in the app/);
    const line = paymentModesLine('cinema', ['handoff']);
    assert.match(line, /own payment page/);
    assert.doesNotMatch(line, /PIN|wallet in the app/);
    assert.equal(paymentModeChoices('cinema', ['handoff'])[0]?.name, "Pay on the cinema's own payment page");
  });

  it('offers only what the store can actually do', () => {
    assert.deepEqual(paymentModeChoices('konga', ['handoff']).map((choice) => choice.mode), ['handoff']);
    assert.deepEqual(paymentModeChoices('konga', ['browser']).map((choice) => choice.name), ['Pay by card at checkout']);
    assert.deepEqual(paymentModeChoices('konga', []), []);
  });

  it('asks a question only when there is something to choose', () => {
    const both = paymentModesLine('chowdeck', ['handoff', 'browser']);
    assert.match(both, /Chowdeck takes payment two ways/);
    assert.match(both, /\*\*Pay from your wallet in the app\*\*/);
    assert.match(both, /\*\*Pay by card at checkout\*\*/);
    // The two things a person actually has to know: the PIN in the app, and the
    // order PIN that comes back from the card path.
    assert.match(both, /asks for your PIN/);
    assert.match(both, /order PIN comes back/);
    assert.match(both, /Which one\?$/);

    const onlyHandoff = paymentModesLine('konga', ['handoff']);
    assert.ok(!onlyHandoff.includes('Which one?'));
    assert.match(onlyHandoff, /Bailey fills your cart/);
    assert.match(onlyHandoff, /log in and pay on Konga's own page/);
    assert.equal(paymentModeChoices('konga', ['handoff'])[0]?.name, "Pay on Konga's own page");

    const onlyBrowser = paymentModesLine('konga', ['browser']);
    assert.match(onlyBrowser, /Bailey pays by card/);
    assert.ok(!onlyBrowser.includes('Which one?'));

    const kongaBoth = paymentModesLine('konga', ['handoff', 'browser']);
    assert.match(kongaBoth, /Konga takes payment two ways/);
    assert.match(kongaBoth, /\*\*Pay on Konga's own page\*\*/);
    assert.match(kongaBoth, /\*\*Pay by card at checkout\*\*/);
    assert.match(kongaBoth, /Which one\?$/);
    assert.doesNotMatch(kongaBoth, /wallet in the app|order PIN/);

    assert.match(paymentModesLine('konga', []), /no way to pay/);
  });
});

describe('which mode is in force', async () => {
  it('says it plainly, naming the store and who pays', () => {
    assert.equal(
      paymentModeStatement('chowdeck', 'handoff'),
      "You are paying Chowdeck from your own account in its app — your wallet or the card you keep there; Bailey places the order and the app asks for your PIN.",
    );
    const browser = paymentModeStatement('chowdeck', 'browser');
    assert.match(browser, /^Bailey is paying Chowdeck by card at its own checkout/);
    assert.match(browser, /approve once with your passkey/);
    assert.match(browser, /order PIN comes back here/);
  });

  it('keeps the code names out of it, which is the whole point of saying it again', () => {
    for (const mode of ['handoff', 'browser'] as const) {
      assert.ok(!/handoff|browser/i.test(paymentModeStatement('konga', mode)));
    }
    assert.equal(
      paymentModeStatement('konga', 'handoff'),
      'You are paying Konga on its own page: Bailey fills your cart, and you log in and pay there.',
    );
    const kongaBrowser = paymentModeStatement('konga', 'browser');
    assert.match(kongaBrowser, /^Bailey is paying Konga by card at its own checkout/);
    assert.match(kongaBrowser, /approve once with your passkey/);
    assert.doesNotMatch(kongaBrowser, /order PIN/);
  });
});
