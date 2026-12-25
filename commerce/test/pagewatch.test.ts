/**
 * What a Nomba or Paystack checkout says, without a card or a merchant secret.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { nombaCheckoutId, paystackCheckoutCode, paystackTransferFromText, paymentVerdict, paymentWatchUrl, readNombaTransfer, readPaymentPage } from '../src/payments/pagewatch.ts';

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

describe('reading the account a Nomba checkout states for a transfer', () => {
  it('reads the order and the account it gives, and refuses a link that is not a Nomba checkout', async () => {
    const seen: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/v1/checkout/order/abc12345')) {
        return Response.json({
          data: {
            order: { orderId: 'abc12345', orderReference: 'ref-1', amount: '20000.00', currency: 'NGN', businessName: 'VIVA CINEMAS' },
            allowedPaymentModes: ['Transfer', 'Card'],
          },
        });
      }
      if (url.endsWith('/v1/checkout/get-checkout-kta/abc12345')) {
        return Response.json({ data: { accountNumber: '7311061265', accountName: 'VIVA CINEMAS LTD', bankName: 'Nombank MFB' } });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    const details = await readNombaTransfer('https://checkout.nomba.com/pay/abc12345', fakeFetch);
    assert.deepEqual(details, {
      bank: 'Nombank MFB',
      accountName: 'VIVA CINEMAS LTD',
      accountNumber: '7311061265',
      amount: '20000.00',
      currency: 'NGN',
      reference: 'ref-1',
      businessName: 'VIVA CINEMAS',
    });
    assert.deepEqual(seen, [
      'https://api.nomba.com/v1/checkout/order/abc12345',
      'https://api.nomba.com/v1/checkout/get-checkout-kta/abc12345',
    ]);
    assert.equal(await readNombaTransfer('https://www.filmhouseng.com/checkout', fakeFetch), null);
    assert.equal(nombaCheckoutId('https://checkout.nomba.com/pay/abc12345'), 'abc12345');
    assert.equal(nombaCheckoutId('https://checkout.paystack.com/abc12345'), null);
  });
});


describe('reading a Paystack checkout link and the account its page states', () => {
  it('reads the checkout code a Paystack link carries', () => {
    assert.equal(paystackCheckoutCode('https://checkout.paystack.com/nvxp04ejmkhew3i'), 'nvxp04ejmkhew3i');
    assert.equal(paystackCheckoutCode('https://checkout.nomba.com/checkout/abc'), null);
    assert.equal(paystackCheckoutCode(null), null);
  });

  it('reads the account the Paystack page states, and refuses a page that does not state all of it', () => {
    const text = [
      'Pay with bank transfer',
      'Account number',
      '0123456789',
      'Bank name',
      'Wema Bank',
      'Account name',
      'PAYSTACK CHECKOUT',
      'Amount',
      '₦8,200.00',
      'Reference',
      'probe-123',
    ].join('\n');
    assert.deepEqual(paystackTransferFromText(text), {
      bank: 'Wema Bank',
      accountName: 'PAYSTACK CHECKOUT',
      accountNumber: '0123456789',
      amount: '8200.00',
      reference: 'probe-123',
    });
    assert.equal(paystackTransferFromText('Pay with bank transfer\nAccount number\n12345\nBank name\nWema Bank'), null);
    assert.equal(paystackTransferFromText('Just a moment...'), null);
  });
});
