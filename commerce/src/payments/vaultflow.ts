/**
 * One browser order, paid with the card its person stored in the vault.
 *
 * The run outlives the call that starts it: the request that asks for the payment
 * answers the moment the vault has an approval to show, and the browser stays on
 * the store's checkout, holding the processor request paused, until the person
 * has answered on their own device. That is the only way this payment can work —
 * the page must still be there when the processor's answer is replayed.
 */
import { CommerceError } from '../core/errors.ts';
import type { DeliveryAddress } from '../core/address.ts';
import type { StoredOrder } from '../core/store.ts';
import type { BrowserProvider } from '../browser/session.ts';
import { reachCardForm, choosePayment } from '../merchants/browser/checkout.ts';
import { VaultPay, type VaultPayCapture, type VaultPayDecision } from '../browser/vaultpay.ts';
import type { VaultCheckouts } from './vaultcheckout.ts';

export interface VaultOrderPaymentInput {
  readonly provider: BrowserProvider;
  readonly checkouts: VaultCheckouts;
  readonly order: StoredOrder;
  /** The Agentcard user whose stored card pays. */
  readonly vaultUserId: string;
  /** The store's variant id, as the quote recorded it. */
  readonly variantId: string;
  readonly address: DeliveryAddress;
  readonly pollMs?: number;
  readonly maxPolls?: number;
  readonly wait?: (ms: number) => Promise<void>;
}

export interface VaultOrderPayment {
  /** Resolves when the processor request was paused and the approval exists. */
  readonly capture: Promise<VaultPayCapture>;
  /** Resolves when the person answered and the answer was replayed, or why it was not. */
  readonly decision: Promise<VaultPayDecision>;
}

export function payOrderWithVault(input: VaultOrderPaymentInput): VaultOrderPayment {
  const { order, provider, checkouts } = input;
  if (!order.checkoutUrl) {
    throw new CommerceError('merchant_unsupported', 'this order has no store page to drive');
  }
  const checkoutUrl = order.checkoutUrl;
  const origin = new URL(checkoutUrl).origin;

  let resolveCapture!: (capture: VaultPayCapture) => void;
  let rejectCapture!: (error: unknown) => void;
  let captured = false;
  const capture = new Promise<VaultPayCapture>((resolve, reject) => {
    resolveCapture = resolve;
    rejectCapture = reject;
  });
  capture.catch(() => undefined);

  const decision = provider.run(
    {
      userId: order.userRefHash,
      city: order.city,
      device: order.device,
      allowlist: [new URL(checkoutUrl).hostname],
      saveSession: true,
    },
    async (run): Promise<VaultPayDecision> => {
      const reached = await reachCardForm(run, {
        origin,
        variantId: input.variantId,
        address: input.address,
        quantity: order.quantity,
        ...(input.address.email ? { email: input.address.email } : {}),
      });
      if (reached.ready !== 'card_form' && reached.ready !== 'payment_choice') {
        throw new CommerceError(
          'store_unavailable',
          `the checkout stopped at its ${reached.ready} step: ${'reason' in reached ? reached.reason : 'no payment step'}`,
        );
      }
      if (reached.ready === 'payment_choice') {
        const instruction = await choosePayment(run, { amount: order.total, prefer: 'card' });
        if (instruction.kind !== 'card') {
          throw new CommerceError('merchant_unsupported', `${instruction.method} is the only way this checkout takes payment, so the card was not used`);
        }
      }
      const pay = new VaultPay({
        run,
        checkouts,
        user: input.vaultUserId,
        merchant: order.merchant,
        total: order.total,
        title: order.title,
        ...(input.pollMs === undefined ? {} : { pollMs: input.pollMs }),
        ...(input.maxPolls === undefined ? {} : { maxPolls: input.maxPolls }),
        ...(input.wait ? { wait: input.wait } : {}),
      });
      await pay.watch();
      await pay.pay();
      const outcome = pay.decision();
      const paused = await pay.captured();
      captured = true;
      resolveCapture(paused);
      return outcome;
    },
  );

  // Whatever ends the run before a request was paused is the caller's answer too:
  // the approval link never arrives, and the reason is the run's own.
  decision.catch((error: unknown) => {
    if (!captured) rejectCapture(error);
  });

  return { capture, decision };
}
