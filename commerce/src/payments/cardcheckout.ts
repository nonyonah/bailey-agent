/**
 * Paying a merchant's checkout by card, through the vault.
 *
 * This is the only path a vaulted card takes. It runs inside a browser run, because
 * the vault needs the page the person is actually on and the injection happens in
 * that page's own fields — an order has no page URL until a run opens one, which is
 * why this is not an HTTP route.
 *
 * A step that needs the person — an OTP, a 3-D Secure challenge — comes back as
 * `pending` with the URL to show them. Nothing is typed after that until they say
 * it is done, and nothing here ever returns the card material to its caller.
 */
import type { Run } from '../browser/session.ts';
import { injectCard, type InjectionReport } from '../browser/card.ts';
import { CommerceError } from '../core/errors.ts';
import { formatMoney, type Money } from '../core/money.ts';
import type { CardConsent } from '../core/consent.ts';
import { approvalCovers } from '../core/order.ts';
import type { StoredOrder } from '../core/store.ts';
import type { CardVault } from './vault.ts';

export interface CardCheckoutDeps {
  readonly run: Run;
  readonly vault: CardVault;
  readonly order: StoredOrder;
  /** The merchant's own domain, which the vault checks for card support. */
  readonly domain: string;
  /** Clicks the merchant's own pay button. Never called when the vault wants a person first. */
  readonly submit?: () => Promise<void>;
  /** The order's ceiling. Defaults to the max_spend the person approved. */
  readonly maxSpend?: Money;
  /** The person's signed consent to charge this order's exact total. */
  readonly cardConsent?: CardConsent;
  /** Sleep between status reads; tests pass a no-op so no real time passes. */
  readonly wait?: (ms: number) => Promise<void>;
  /**
   * Called once the vault has minted the transaction and before the store's own
   * pay button is clicked, so the caller can record which transaction may be
   * charged even if this process dies mid-run.
   */
  readonly onTransaction?: (transactionId: string) => Promise<void> | void;
  /** True once this process has lost the lease, so a charge in flight stops instead of continuing. */
  readonly aborted?: () => boolean;
}

export type CardCheckoutResult =
  | {
      readonly kind: 'paid';
      readonly transactionId: string;
      readonly injection: InjectionReport;
      /**
       * The store's own order PIN, when its page states one. A card payment on a
       * store that hands out a delivery PIN is only useful to the person with it.
       */
      readonly orderPin?: string | null;
      /** The store's own order number, when the payment created one. */
      readonly merchantOrderRef?: string | null;
      /** The payment page the store opened, when it is one to watch. */
      readonly statusUrl?: string | null;
      /** The final total the store's own page stated, when it differs from the quote. */
      readonly amount?: Money;
    }
  | {
      readonly kind: 'pending';
      readonly transactionId: string;
      readonly approvalUrl: string | null;
      readonly merchantOrderRef?: string | null;
      readonly statusUrl?: string | null;
      readonly amount?: Money;
      /**
       * True when the store's own payment page was handed to the person to pay
       * on, rather than filled here: that page is never card-filled later.
       */
      readonly handedOff?: boolean;
      /**
       * Why the vault card was not filled, when a second verification would be
       * the wrong ask — the order is already approved, and the encrypted rail
       * cannot carry it. Never a link.
       */
      readonly reason?: string;
      /** The rail the vault chose, so a pending result says which one and why. */
      readonly rail?: string;
    }
  | { readonly kind: 'failed'; readonly transactionId: string; readonly merchantOrderRef?: string | null; readonly statusUrl?: string | null; readonly amount?: Money };

export async function payByCard(deps: CardCheckoutDeps): Promise<CardCheckoutResult> {
  const { run, vault, order } = deps;
  if (!vault.enabled) {
    throw new CommerceError('rail_unavailable', 'the card vault is off; pay this by transfer or hand the page to the person');
  }
  if (!approvalCovers(order)) {
    throw new CommerceError('approval_required', 'the person has not approved this order yet');
  }

  const check = await vault.merchantCheck(deps.domain);
  if (check !== 'supported') {
    await run.audit('card_merchant_unsupported', { merchant: order.merchant, domain: deps.domain });
    throw new CommerceError('merchant_unsupported', `${deps.domain} cannot be paid by card through the vault`, { merchant: order.merchant });
  }

  const prepared = await vault.prepare(
    {
      domain: deps.domain,
      merchantName: order.merchant,
      countryCode: 'NG',
      pageUrl: run.page.url(),
      total: order.total,
      // One purchase, this exact total. A unit price we computed by dividing a total
      // with fees in it would be a number the merchant never stated.
      lineItems: [{ title: order.title, quantity: 1, unitAmount: formatMoney(order.total) }],
      userRefHash: order.userRefHash,
      orderId: order.id,
      termsHash: order.termsHash,
      // The person's passkey approval over this exact order is the consent the
      // card is charged under; a vault need not ask them a second time. It is a
      // signed token bound to this order's total, so a changed total or an old
      // approval never stands in for the card network's own verification.
      ...(deps.cardConsent === undefined ? {} : { cardConsent: deps.cardConsent }),
    },
    deps.maxSpend ?? order.maxSpend,
    order.id,
  );
  // Record the transaction before anything can be submitted: a charge this
  // process could not record must not go out, or a restart would see nothing.
  await deps.onTransaction?.(prepared.transactionId);

  if (prepared.nextAction !== 'payment_ready') {
    await run.audit('card_handoff', {
      transaction: prepared.transactionId,
      next_action: prepared.nextAction,
      ...(prepared.rail === undefined ? {} : { rail: prepared.rail }),
      ...(prepared.reason === undefined ? {} : { reason: prepared.reason }),
    });
    return {
      kind: 'pending',
      transactionId: prepared.transactionId,
      approvalUrl: prepared.nextAction === 'encrypted_card_unavailable' ? null : (prepared.approvalUrl ?? null),
      ...(prepared.reason === undefined ? {} : { reason: prepared.reason }),
      ...(prepared.rail === undefined ? {} : { rail: prepared.rail }),
    };
  }

  const card = await vault.placeholder(prepared.transactionId, order.total);
  const injection = await injectCard(run, card);
  // From the moment the store's own pay button is clicked the card may be
  // charged: a throw after that is an unknown outcome, never "nothing was
  // charged". Only the caller can reconcile it by reading the transaction.
  let submitted = false;
  try {
    if (deps.aborted?.()) {
      throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-card again. Nothing was charged by this attempt.', {
        lease_lost: true,
      });
    }
    if (deps.submit) {
      submitted = true;
      await deps.submit();
    }
    // A charge lands at the network a moment after submit: read, then re-read for a
    // few seconds rather than calling a successful payment "pending" on the first look.
    const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let outcome = await vault.status(prepared.transactionId);
    for (let attempt = 0; attempt < 5 && outcome === 'pending'; attempt += 1) {
      if (deps.aborted?.()) {
        throw new CommerceError('outcome_unknown', 'this payment lost its lease after the card was submitted; reconcile it before charging again', {
          transaction_id: prepared.transactionId,
          may_have_charged: true,
          lease_lost: true,
        });
      }
      await wait(2_000);
      outcome = await vault.status(prepared.transactionId);
    }
    await run.audit('card_checkout', {
      transaction: prepared.transactionId,
      outcome,
      ...(prepared.rail === undefined ? {} : { rail: prepared.rail }),
    });
    if (outcome === 'paid') return { kind: 'paid', transactionId: prepared.transactionId, injection };
    if (outcome === 'failed') return { kind: 'failed', transactionId: prepared.transactionId };
    return { kind: 'pending', transactionId: prepared.transactionId, approvalUrl: null };
  } catch (error) {
    if (!submitted) throw error;
    if (error instanceof CommerceError && error.code === 'outcome_unknown') throw error;
    const reason = error instanceof Error ? error.message : 'the payment could not be read after it was submitted';
    throw new CommerceError(
      'outcome_unknown',
      `the card was submitted to the store but the payment's outcome could not be read (${reason}); it may have been charged`,
      {
        transaction_id: prepared.transactionId,
        may_have_charged: true,
        reason,
        ...(error instanceof CommerceError ? { cause_code: error.code, ...error.details } : {}),
      },
    );
  }
}
