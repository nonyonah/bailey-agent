/**
 * What a Nomba or Paystack checkout says, without a card or a merchant secret.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { paymentVerdict, paymentWatchUrl, readPaymentPage } from '../src/payments/pagewatch.ts';

describe('which pages are watched', () => {
  it('accepts only a Nomba or Paystack checkout', () => {
    assert.equal(paymentWatchUrl('https://checkout.nomba.com/checkout/abc'), true);
    assert.equal(paymentWatchUrl('https://checkout.paystack.com/abc123'), true);
    assert.equal(paymentWatchUrl('https://www.filmhouseng.com/checkout'), false);
    assert.equal(paymentWatchUrl('http://checkout.nomba.com/checkout/abc'), false);
  });
});

describe('reading the status the page polls', () => {
  it('reads a successful Paystack checkout and leaves a missing one pending', async () => {
    const paid = await readPaymentPage('https://checkout.paystack.com/good', async () => Response.json({
      status: true,
      data: { status: 'success' },
    }));
    assert.equal(paid.verdict, 'paid');

    const missing = await readPaymentPage('https://checkout.nomba.com/checkout/missing', async () => Response.json({
      message: 'Unable to find Order for missing',
    }, { status: 400 }));
    assert.equal(missing.verdict, 'pending');
    assert.match(missing.evidence, /no order/i);

    const failed = await readPaymentPage('https://checkout.paystack.com/bad', async () => Response.json({
      status: true,
      data: { status: 'failed' },
    }));
    assert.equal(failed.verdict, 'failed');
    const reversed = await readPaymentPage('https://checkout.paystack.com/back', async () => Response.json({
      data: { status: 'reversed' },
    }));
    assert.equal(reversed.verdict, 'failed');
  });

  it('reads Nomba success and an abandoned Paystack checkout as unsuccessful', () => {
    assert.equal(paymentVerdict('PAYMENT SUCCESSFUL'), 'paid');
    assert.equal(paymentVerdict('Transaction abandoned'), 'failed');
    assert.equal(paymentVerdict(''), 'pending');
  });
});
