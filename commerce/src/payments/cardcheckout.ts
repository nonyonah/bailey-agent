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
}

export type CardCheckoutResult =
  | { readonly kind: 'paid'; readonly transactionId: string; readonly injection: InjectionReport }
  | { readonly kind: 'pending'; readonly transactionId: string; readonly approvalUrl: string | null }
  | { readonly kind: 'failed'; readonly transactionId: string };

export async function payByCard(deps: CardCheckoutDeps): Promise<CardCheckoutResult> {
  const { run, vault, order } = deps;
  if (!vault.enabled) {
    throw new CommerceError('rail_unavailable', 'the card vault is off; pay this by transfer or hand the page to the person');
  }
  if (!order.approval) {
    throw new CommerceError('approval_required', 'the person has not approved this order yet');
  }

  const check = await vault.merchantCheck(deps.domain);
  if (check.kind === 'unknown') {
    // The vault could not answer, which is not a verdict on the merchant: honor the
    // retry it states, and refuse rather than guess at a checkout type.
    await run.audit('card_merchant_unknown', {
      merchant: order.merchant,
      domain: deps.domain,
      reason: check.reason ?? null,
    });
    throw new CommerceError(
      'store_unavailable',
      `the vault could not say whether ${deps.domain} can be paid by card${check.reason ? ` (${check.reason})` : ''}; try again`,
      { merchant: order.merchant, reason: check.reason ?? null },
    );
  }

  // `supported` means the merchant speaks UCP, and anything else — `no_manifest` most
  // often — is not a refusal: it means the merchant's own checkout page is the way in,
  // which is the one path this function drives. v1 pays in the browser either way, so
  // the audit says the structured checkout was available rather than implying we used it.
  await run.audit('card_merchant_checked', {
    merchant: order.merchant,
    domain: deps.domain,
    kind: check.kind,
    reason: check.reason ?? null,
    structured_available: check.kind === 'supported',
  });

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
    },
    deps.maxSpend ?? order.maxSpend,
    order.id,
  );

  if (prepared.nextAction !== 'payment_ready') {
    await run.audit('card_handoff', { transaction: prepared.transactionId, next_action: prepared.nextAction });
    return { kind: 'pending', transactionId: prepared.transactionId, approvalUrl: prepared.approvalUrl ?? null };
  }

  const card = await vault.placeholder(prepared.transactionId, order.total);
  const injection = await injectCard(run, card);
  if (deps.submit) await deps.submit();

  const outcome = await vault.status(prepared.transactionId);
  await run.audit('card_checkout', { transaction: prepared.transactionId, outcome });
  if (outcome === 'paid') return { kind: 'paid', transactionId: prepared.transactionId, injection };
  if (outcome === 'failed') return { kind: 'failed', transactionId: prepared.transactionId };
  return { kind: 'pending', transactionId: prepared.transactionId, approvalUrl: null };
}
