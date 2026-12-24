import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chooseRail, offerFromUrl } from '../src/merchants/payrail.ts';
import { CommerceError } from '../src/core/errors.ts';

describe('pay rails', () => {
  it('does not offer Zinc while it is held, even on Amazon', () => {
    const choice = chooseRail(offerFromUrl('https://www.amazon.com/dp/B0EXAMPLE', true));
    assert.deepEqual(choice.rails, ['vault']);
    assert.equal(choice.chosen, 'vault');
    assert.throws(
      () => chooseRail(offerFromUrl('https://www.amazon.com/dp/B0EXAMPLE', true), 'usdc'),
      (error: CommerceError) => error.message.includes('Zinc is held'),
    );
  });

  it('asks the person when Zinc is on, and names the fee', () => {
    const offer = offerFromUrl('https://www.amazon.com/dp/B0EXAMPLE', true);
    const choice = chooseRail(offer, undefined, true);
    assert.deepEqual(choice.rails, ['usdc', 'vault']);
    assert.equal(choice.needs, 'answer');
    assert.match(choice.ask, /\$1/);
    assert.match(choice.ask, /Do not pick/);
    assert.equal(choice.paid, false);
    assert.equal(choice.chosen, undefined);
  });

  it('takes USDC on Base for Amazon only after they ask for it and Zinc is on', () => {
    const choice = chooseRail(offerFromUrl('https://www.amazon.com/dp/B0EXAMPLE'), 'usdc', true);
    assert.equal(choice.chosen, 'usdc');
    assert.match(choice.next_step, /Base/);
    assert.match(choice.next_step, /Solana is off/);
    assert.equal(choice.paid, false);
  });

  it('refuses the vault card on a Zinc-only order', () => {
    assert.throws(
      () => chooseRail(offerFromUrl('https://www.walmart.com/ip/1'), 'vault', true),
      (error: CommerceError) => error.code === 'merchant_unsupported',
    );
  });

  it('refuses USDC on a store Zinc does not order', () => {
    const offer = offerFromUrl('https://www.konga.com/product/rice', true);
    assert.throws(
      () => chooseRail(offer, 'usdc'),
      (error: CommerceError) => error.code === 'merchant_unsupported',
    );
    assert.equal(chooseRail(offer).chosen, 'vault');
  });
});
