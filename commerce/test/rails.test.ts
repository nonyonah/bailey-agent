import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney } from '../src/core/money.ts';
import { BankTransferRail, FlutterwaveRail, PaystackRail, railFor, type PaymentRail } from '../src/payments/rails.ts';
import type { Run } from '../src/browser/session.ts';

const naira = (value: string) => parseMoney(value, 'NGN');

interface Raw {
  bank: string;
  accountName: string;
  accountNumber: string;
  amount: string;
  reference: string;
  expiry: string;
  status: string;
  settledAmount: string;
}

function raw(overrides: Partial<Raw> = {}): Raw {
  return {
    bank: 'GTBank',
    accountName: 'BAILEY CHECKOUT / JUMMIA',
    accountNumber: '0123456789',
    amount: '₦ 6,700.00',
    reference: 'PSK-123',
    expiry: 'Transfer within 30 minutes',
    status: '',
    settledAmount: '',
    ...overrides,
  };
}

/** A stand-in page that returns the next raw reading on each poll. */
function fakeRun(readings: Raw[]): { run: Run; audits: string[] } {
  const audits: string[] = [];
  let index = 0;
  const page = {
    evaluate: async () => readings[Math.min(index, readings.length - 1)],
    waitForTimeout: async () => {
      index += 1;
    },
  };
  return {
    run: { page, audit: async (action: string) => void audits.push(action) } as unknown as Run,
    audits,
  };
}

describe('checkout rails', () => {
  it('claims only its own processor hosts', () => {
    const paystack = new PaystackRail();
    assert.equal(paystack.matches('https://checkout.paystack.com/abc'), true);
    assert.equal(paystack.matches('https://paystack.com.evil.example/'), false);
    assert.equal(paystack.matches('https://checkout.flutterwave.com/abc'), false);
    assert.equal(new FlutterwaveRail().matches('https://checkout.flutterwave.com/abc'), true);
    assert.equal(railFor('https://checkout.paystack.com/x').id, 'paystack');
    assert.equal(railFor('https://checkout.flutterwave.com/x').id, 'flutterwave');
    assert.equal(railFor('https://www.jumia.com.ng/checkout/').id, 'bank_transfer');
  });

  it('reads the transfer details the page states, including the amount', async () => {
    const { run, audits } = fakeRun([raw()]);
    const details = await new PaystackRail().readTransfer(run, naira('6700.00'));
    assert.ok(details);
    assert.equal(details.rail, 'paystack');
    assert.equal(details.bank, 'GTBank');
    assert.equal(details.accountName, 'BAILEY CHECKOUT / JUMMIA');
    assert.equal(details.accountNumber, '0123456789');
    assert.deepEqual(details.amount, { currency: 'NGN', units: 670_000 });
    assert.ok(details.expiresAt && details.expiresAt > Date.now());
    assert.ok(audits.includes('transfer_details_read'));
  });

  it('refuses a page total that disagrees with the quote', async () => {
    const { run } = fakeRun([raw({ amount: '₦ 7,200.00' })]);
    await assert.rejects(
      () => new PaystackRail().readTransfer(run, naira('6700.00')),
      (error: Error & { code?: string }) => error.code === 'approval_changed',
    );
  });

  it('refuses to show a transfer it cannot name or number', async () => {
    await assert.rejects(
      () => new PaystackRail().readTransfer(fakeRun([raw({ accountNumber: '' })]).run, naira('6700.00')),
      /transfer account number/,
    );
    await assert.rejects(
      () => new PaystackRail().readTransfer(fakeRun([raw({ accountName: '' })]).run, naira('6700.00')),
      /account name/,
    );
  });

  it('reports nothing when the page shows no transfer block', async () => {
    const { run } = fakeRun([raw({ bank: '', accountNumber: '', accountName: '', amount: '' })]);
    assert.equal(await new PaystackRail().readTransfer(run, naira('6700.00')), null);
  });

  it('watches the page for the processor’s own verdict and checks the amount', async () => {
    const paid = fakeRun([raw({ status: 'Successful', settledAmount: '6700.00' })]);
    assert.equal(await new PaystackRail().watch(paid.run, naira('6700.00'), { timeoutMs: 200, pollMs: 5 }), 'paid');
    assert.ok(paid.audits.includes('payment_paid'));

    const wrong = fakeRun([raw({ status: 'successful', settledAmount: '7200.00' })]);
    assert.equal(await new PaystackRail().watch(wrong.run, naira('6700.00'), { timeoutMs: 200, pollMs: 5 }), 'failed');
    assert.ok(wrong.audits.includes('payment_amount_mismatch'));

    const declined = fakeRun([raw({ status: 'declined' })]);
    assert.equal(await new PaystackRail().watch(declined.run, naira('6700.00'), { timeoutMs: 200, pollMs: 5 }), 'failed');
  });

  it('returns pending, never paid, when the page does not settle in the window', async () => {
    const { run } = fakeRun([raw({ status: 'Awaiting transfer' })]);
    assert.equal(await new PaystackRail().watch(run, naira('6700.00'), { timeoutMs: 40, pollMs: 5 }), 'pending');
  });

  it('keeps every processor behind the same interface', () => {
    const rails: PaymentRail[] = [new PaystackRail(), new FlutterwaveRail(), new BankTransferRail()];
    assert.deepEqual(rails.map((rail) => rail.id), ['paystack', 'flutterwave', 'bank_transfer']);
    for (const rail of rails) assert.equal(typeof rail.readTransfer, 'function');
  });
});
