/**
 * Payment rails behind one interface: a bank transfer read off the merchant's own
 * checkout page, and (behind a flag) a vaulted card. Nothing here holds funds.
 *
 * A transfer rail reads the bank, account name, account number, exact amount and
 * expiry off the page in front of the person, then watches the page for the
 * processor's own outcome. It never composes an amount.
 */
import type { Money } from '../core/money.ts';
import { parseMoney } from '../core/money.ts';
import { CommerceError } from '../core/errors.ts';
import type { Run } from '../browser/session.ts';

export type RailId = 'bank_transfer' | 'paystack' | 'flutterwave' | 'card_vault';

export interface TransferDetails {
  readonly rail: RailId;
  readonly bank: string;
  readonly accountName: string;
  readonly accountNumber: string;
  readonly amount: Money;
  readonly reference: string;
  readonly expiresAt: number | null;
}

export type PaymentOutcome = 'paid' | 'pending' | 'failed' | 'unknown';

export interface PaymentRail {
  readonly id: RailId;
  /** Hosts whose checkout pages this rail understands. */
  readonly hosts: readonly string[];
  matches(url: string): boolean;
  /** Read the transfer instructions the page is showing, or null when it shows none. */
  readTransfer(run: Run, expected: Money): Promise<TransferDetails | null>;
  /** Watch the page for the processor's own verdict. Never guesses. */
  watch(run: Run, expected: Money, options?: { timeoutMs?: number; pollMs?: number }): Promise<PaymentOutcome>;
}

interface RawTransfer {
  bank: string;
  accountName: string;
  accountNumber: string;
  amount: string;
  reference: string;
  expiry: string;
  status: string;
  settledAmount: string;
}

/**
 * Runs inside the page. The aliases cover Paystack's transfer screen and
 * Flutterwave's account-details block without trusting anything else on the page.
 */
export function extractTransfer(): RawTransfer {
  const text = (selectors: string[]): string => {
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && node.textContent && node.textContent.trim()) return node.textContent.trim();
    }
    return '';
  };
  return {
    bank: text(['[data-transfer-bank]', '[data-cy="transfer-bank"]', '.transfer-details .bank']),
    accountName: text(['[data-transfer-account-name]', '[data-cy="transfer-account-name"]', '.transfer-details .account-name']),
    accountNumber: text(['[data-transfer-account-number]', '[data-cy="transfer-account-number"]', '.transfer-details .account-number']),
    amount: text(['[data-transfer-amount]', '[data-cy="transfer-amount"]', '.transfer-details .amount']),
    reference: text(['[data-transfer-reference]', '[data-cy="transfer-reference"]', '.transfer-details .reference']),
    expiry: text(['[data-transfer-expiry]', '[data-cy="transfer-expiry"]', '.transfer-details .expiry']),
    status: text(['[data-payment-status]', '[data-cy="payment-status"]', '#payment-status']),
    settledAmount: text(['[data-settled-amount]', '[data-cy="settled-amount"]']),
  };
}

export abstract class CheckoutPageRail implements PaymentRail {
  abstract readonly id: RailId;
  abstract readonly hosts: readonly string[];

  matches(url: string): boolean {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return this.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    } catch {
      return false;
    }
  }

  async readTransfer(run: Run, expected: Money): Promise<TransferDetails | null> {
    const raw = await run.page.evaluate(extractTransfer);
    if (!raw.bank && !raw.accountNumber) return null;
    if (!raw.accountNumber || !/^\d{6,12}$/.test(raw.accountNumber.replaceAll(' ', ''))) {
      throw new CommerceError('merchant_unsupported', 'the checkout page did not show a transfer account number');
    }
    if (!raw.accountName) {
      throw new CommerceError('merchant_unsupported', 'the checkout page did not show an account name');
    }
    if (!raw.amount) {
      throw new CommerceError('store_unavailable', 'the checkout page did not state the amount to transfer');
    }
    const amount = parseMoney(raw.amount.replace(/[^\d.,]/g, '').replaceAll(',', ''), expected.currency);
    if (amount.units !== expected.units) {
      // The page is the authority; if it disagrees with the quote, the person is told.
      throw new CommerceError('approval_changed', 'the checkout total differs from the quote; ask the person again', {
        quote: expected,
        page: amount,
      });
    }
    let expiresAt: number | null = null;
    const minutes = /(\d{1,3})\s*(?:min|minute)/i.exec(raw.expiry);
    if (minutes) expiresAt = Date.now() + Number(minutes[1]) * 60_000;
    await run.audit('transfer_details_read', { rail: this.id, amount: amount.units });
    return {
      rail: this.id,
      bank: raw.bank,
      accountName: raw.accountName,
      accountNumber: raw.accountNumber.replaceAll(' ', ''),
      amount,
      reference: raw.reference,
      expiresAt,
    };
  }

  async watch(run: Run, expected: Money, options: { timeoutMs?: number; pollMs?: number } = {}): Promise<PaymentOutcome> {
    const timeoutMs = options.timeoutMs ?? 90_000;
    const pollMs = options.pollMs ?? 3_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await run.page.evaluate(extractTransfer);
      const status = raw.status.toLowerCase();
      if (status) {
        if (/success|successful|paid|confirmed/.test(status)) {
          const settled = raw.settledAmount || raw.amount;
          if (!settled) return 'unknown';
          const paid = parseMoney(settled.replace(/[^\d.,]/g, '').replaceAll(',', ''), expected.currency);
          if (paid.units !== expected.units) {
            await run.audit('payment_amount_mismatch', { rail: this.id, expected: expected.units, settled: paid.units });
            return 'failed';
          }
          await run.audit('payment_paid', { rail: this.id, amount: paid.units });
          return 'paid';
        }
        if (/fail|declined|cancelled|expired/.test(status)) {
          await run.audit('payment_failed', { rail: this.id, status });
          return 'failed';
        }
      }
      await run.page.waitForTimeout(pollMs);
    }
    await run.audit('payment_pending', { rail: this.id });
    return 'pending';
  }
}

export class BankTransferRail extends CheckoutPageRail {
  readonly id = 'bank_transfer' as const;
  readonly hosts = ['paystack.com', 'flutterwave.com'];
}

export class PaystackRail extends CheckoutPageRail {
  readonly id = 'paystack' as const;
  readonly hosts = ['paystack.com', 'checkout.paystack.com'];
}

export class FlutterwaveRail extends CheckoutPageRail {
  readonly id = 'flutterwave' as const;
  readonly hosts = ['flutterwave.com', 'checkout.flutterwave.com'];
}

export const RAILS: readonly PaymentRail[] = [new PaystackRail(), new FlutterwaveRail()];

/** The rail whose processor is on this page, or the generic transfer reader. */
export function railFor(url: string): PaymentRail {
  return RAILS.find((rail) => rail.matches(url)) ?? new BankTransferRail();
}
