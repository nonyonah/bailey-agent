/**
 * Driving a merchant's own checkout, up to the card form and no further.
 *
 * A store without a protocol has one long path: its cart endpoint, its cart
 * page, its checkout steps, and finally a card form. Every one of those is the
 * merchant's own, so this module reads and clicks the way a person would, and
 * records what it walked through instead of asserting success it cannot see.
 *
 * It never submits a payment. The only controls it presses are the ones that
 * move from one step to the next; anything that says pay, place the order or
 * confirm and pay is refused outright, because a card form reached is a result
 * and a card form submitted is a purchase.
 */
import { CommerceError } from '../../core/errors.ts';
import type { DeliveryAddress } from '../../core/address.ts';
import type { Run } from '../../browser/session.ts';
import { injectAddress } from '../../browser/address.ts';
import { CARD_SELECTORS } from '../../browser/card.ts';

export interface ReachOptions {
  /** The store's own origin, such as `https://www.supermart.ng`. */
  readonly origin: string;
  /** The store's variant id, which its cart endpoint takes. */
  readonly variantId: string;
  readonly address: DeliveryAddress;
  readonly quantity?: number;
  /** The email the checkout asks for; the address's own when it carries one. */
  readonly email?: string;
  /** How many step-to-step moves to make before giving up. */
  readonly steps?: number;
}

export type Reached =
  | { readonly ready: 'card_form'; readonly cardFields: readonly string[]; readonly url: string; readonly steps: readonly string[] }
  | { readonly ready: 'payment_choice'; readonly choices: readonly string[]; readonly url: string; readonly steps: readonly string[] }
  | { readonly ready: 'address'; readonly url: string; readonly steps: readonly string[]; readonly reason: string }
  | { readonly ready: 'stuck'; readonly url: string; readonly steps: readonly string[]; readonly reason: string };

const CONTINUE = /continue|next step|save and continue|go to (shipping|payment)/i;
const NEVER = /pay\b|place (the )?order|complete order|confirm and pay|submit order|buy now/i;

function hostOf(origin: string): string {
  return new URL(origin).host;
}

async function go(run: Run, url: string): Promise<void> {
  await run.open(url);
}

/**
 * Any overlay in the way, closed the way a person closes one: its own close
 * control, then Escape. A checkout that keeps its overlay is not one we can
 * press through, and that is reported rather than fought.
 */
async function dismissOverlays(run: Run): Promise<boolean> {
  // A close control is only a close control when it belongs to a dialog: a bare
  // element with "close" in its class is a link on half the web, and clicking one
  // leaves the page we were on.
  const closers = [
    '[role="dialog"] button[aria-label*="close" i]',
    '[class*="modal"] button[aria-label*="close" i]',
    '[class*="popup"] button[aria-label*="close" i]',
    '[role="dialog"] button:has-text("×")',
    '[class*="modal"] button:has-text("×")',
    '[class*="popup"] button:has-text("×")',
    '[role="dialog"] button[class*="close" i]',
    '[class*="modal"] button[class*="close" i]',
    '[role="dialog"] button:has-text("Close")',
    '[class*="modal"] button:has-text("Close")',
    '[class*="popup"] button:has-text("Close")',
    '[class*="overlay"] button:has-text("Close")',
  ];
  for (const selector of closers) {
    const control = run.page.locator(selector).first();
    if ((await control.count().catch(() => 0)) === 0) continue;
    if (!(await control.isVisible().catch(() => false))) continue;
    const closed = await control.click({ timeout: 3_000 }).then(() => true).catch(() => false);
    if (closed) {
      await run.audit('overlay_dismissed', { control: selector });
      return true;
    }
  }
  await run.page.keyboard.press('Escape').catch(() => undefined);
  return false;
}

/** Visible, and not part of a footer: every store has a newsletter box with an email input. */
async function visibleNotInFooter(run: Run, selectors: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const selector of selectors) {
    const locator = run.page.locator(selector).first();
    if ((await locator.count().catch(() => 0)) === 0) continue;
    if (!(await locator.isVisible().catch(() => false))) continue;
    const inFooter = await locator
      .evaluate((node) => Boolean(node.closest('footer, [class*="newsletter" i], [class*="footer" i]')))
      .catch(() => true);
    if (!inFooter) out.push(selector);
  }
  return out;
}

/**
 * Some carts state a condition of sale — "I agree to the terms and refund
 * policy" — and their checkout button does nothing until it is ticked. Ticking
 * that box is the same act the person would do, and it is recorded.
 */
async function agreeToTerms(run: Run): Promise<boolean> {
  const boxes = run.page.locator('input[type="checkbox"]:visible');
  const total = await boxes.count().catch(() => 0);
  for (let index = 0; index < Math.min(total, 10); index += 1) {
    const box = boxes.nth(index);
    const label = await box
      .evaluate((node) => {
        const own = node.closest('label')?.textContent ?? '';
        const sibling = node.parentElement?.textContent ?? '';
        return `${own} ${sibling}`.replace(/\s+/g, ' ').trim().slice(0, 120);
      })
      .catch(() => '');
    if (!/terms|conditions|agree|policy|refund/i.test(label)) continue;
    if (await box.isChecked().catch(() => false)) return false;
    // A styled checkbox is often not clickable at its own coordinates; a DOM
    // click is the same event a person's click sends, and it is verified after.
    await box.check({ timeout: 4_000 }).catch(() => undefined);
    if (!(await box.isChecked().catch(() => false))) {
      await box.evaluate((node) => (node as HTMLInputElement).click()).catch(() => undefined);
    }
    if (!(await box.isChecked().catch(() => false))) {
      const clickable = run.page.locator('label:has-text("terms"), label:has-text("agree")').first();
      await clickable.click({ timeout: 3_000 }).catch(() => undefined);
    }
    // Recorded only when it is really ticked: an audit line that says accepted
    // while the box is empty is worse than no line at all.
    if (!(await box.isChecked().catch(() => false))) return false;
    await run.audit('terms_accepted', { label: label.slice(0, 60) });
    return true;
  }
  return false;
}

/** What the page shows now, in the order a checkout asks for it. */
async function stageOf(run: Run): Promise<{ stage: 'card' | 'address' | 'contact' | 'payment' | 'none'; found: string[] }> {
  const visible = async (selectors: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const selector of selectors) {
      const locator = run.page.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (count === 0) continue;
      if (await locator.isVisible().catch(() => false)) out.push(selector);
    }
    return out;
  };
  const card = await visible([...CARD_SELECTORS.number, ...CARD_SELECTORS.cvc]);
  if (card.length > 0) return { stage: 'card', found: card };
  const email = await visibleNotInFooter(run, ['input[autocomplete="email"]', 'input[type="email"]', 'input[name*="email" i]']);
  const street = await visible(['input[autocomplete="address-line1"]', 'input[name*="address1" i]', 'input[name*="address" i]']);
  if (street.length > 0) return { stage: 'address', found: street };
  if (email.length > 0) return { stage: 'contact', found: email };
  const payment = await visible(['input[name*="payment" i]', '[data-payment-method]', 'input[type="radio"]']);
  if (payment.length > 0) return { stage: 'payment', found: payment };
  return { stage: 'none', found: [] };
}

/**
 * What the store offers to pay with. A Shopify checkout states these as radios or
 * labels — Paystack, Bank Transfer, Pay on delivery — and the card form lives
 * behind whichever of them is chosen, often on the gateway's own page.
 */
async function paymentChoices(run: Run): Promise<string[]> {
  const words = /paystack|flutterwave|monnify|bank transfer|pay on delivery|opay|card|credit|debit/i;
  return run.page
    .locator('label:visible, [role="radio"]:visible, button:visible')
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 40))
    .then((labels) => labels.filter((label) => words.test(label) && label.length <= 60).slice(0, 8))
    .catch(() => []);
}

/** The control that moves to the next step, and never the one that pays. */
async function pressContinue(run: Run): Promise<string | null> {
  const candidates = run.page.locator('button:visible, a[role="button"]:visible, input[type="submit"]:visible');
  const total = await candidates.count().catch(() => 0);
  for (let index = 0; index < Math.min(total, 25); index += 1) {
    const control = candidates.nth(index);
    const label = `${(await control.textContent().catch(() => '')) ?? ''} ${(await control.getAttribute('value').catch(() => '')) ?? ''}`.trim();
    if (label === '' || !CONTINUE.test(label) || NEVER.test(label)) continue;
    await control.click({ timeout: 8_000 }).catch(() => undefined);
    await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await run.page.waitForTimeout(1_500);
    return label.slice(0, 60);
  }
  return null;
}

/**
 * Fill the store's cart, reach its checkout, and walk the steps until the card
 * fields are on screen. Stops there: the caller decides what pays it.
 */
export async function reachCardForm(run: Run, options: ReachOptions): Promise<Reached> {
  const origin = new URL(options.origin).origin;
  const host = hostOf(origin);
  // The scheme is the store's own: every real store is https, and a fixture
  // store is served over loopback http.
  const scheme = new URL(origin).protocol;
  const steps: string[] = [];

  // A Shopify storefront fills its cart with this endpoint; the button on the
  // page does the same call and a welcome overlay can cover the button.
  const added = await run.page.evaluate(
    async (input: { cartUrl: string; variantId: string; quantity: number }) => {
      const response = await fetch(input.cartUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ id: input.variantId, quantity: input.quantity }] }),
      });
      const body = await response.text();
      return { status: response.status, body: body.slice(0, 200) };
    },
    { cartUrl: `${scheme}//${host}/cart/add.js`, variantId: options.variantId, quantity: options.quantity ?? 1 },
  );
  if (added.status < 200 || added.status >= 300) {
    await run.audit('cart_refused', { status: added.status });
    throw new CommerceError(
      'merchant_unsupported',
      `this store did not take the item into its cart (${added.status}); it is not a storefront this path can fill`,
    );
  }
  steps.push('cart_filled');
  await run.audit('cart_filled', { host, quantity: options.quantity ?? 1 });

  const cartUrl = `${scheme}//${host}/cart`;
  await go(run, cartUrl);
  await run.page.waitForTimeout(1_500);
  await dismissOverlays(run);
  // A close control that was really a link can leave the cart; the cart is where
  // this step belongs, so it is opened again rather than reported as missing.
  if (!run.page.url().startsWith(cartUrl)) {
    await go(run, cartUrl);
    await run.page.waitForTimeout(1_500);
    await dismissOverlays(run);
  }

  const checkoutControl = run.page
    .locator('button[name="checkout"], #checkout, a[href*="/checkouts"], button:has-text("Check out"), a:has-text("Check out")')
    .first();
  if ((await checkoutControl.count().catch(() => 0)) === 0) {
    return { ready: 'stuck', url: run.page.url(), steps, reason: 'the cart has no checkout control' };
  }
  await agreeToTerms(run);
  await dismissOverlays(run);
  const before = run.page.url();
  await checkoutControl.click({ timeout: 8_000 }).catch(() => undefined);
  await run.page.waitForURL((url) => url.toString() !== before, { timeout: 6_000 }).catch(() => undefined);
  // A theme whose button is under an element of its own, or whose click a script
  // swallows, still submits the same form the button belongs to: that submit is
  // the act, with the button named so the store knows it was the checkout.
  if (run.page.url() === before) {
    await run.page.evaluate(() => {
      const button = document.querySelector('button[name="checkout"], #checkout') as HTMLButtonElement | null;
      const form = button?.closest('form') ?? document.querySelector('form[action="/cart"], form[action*="/cart"]');
      if (form instanceof HTMLFormElement) {
        if (button && 'requestSubmit' in form) form.requestSubmit(button);
        else form.submit();
      }
    }).catch(() => undefined);
    await run.page.waitForURL((url) => url.toString() !== before, { timeout: 10_000 }).catch(() => undefined);
  }
  await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await run.page.waitForTimeout(3_000);
  await dismissOverlays(run);
  steps.push('checkout_opened');

  const limit = Math.max(1, options.steps ?? 4);
  for (let move = 0; move < limit; move += 1) {
    const stage = await stageOf(run);
    if (stage.stage === 'card') {
      const cardFields = stage.found
        .map((selector) => (selector.includes('cc-number') || selector.includes('cardnumber') ? 'number' : 'cvc'))
        .filter((field, index, all) => all.indexOf(field) === index);
      steps.push('card_form');
      await run.audit('card_form_reached', { url: run.page.url(), fields: cardFields.join(',') });
      return { ready: 'card_form', cardFields, url: run.page.url(), steps };
    }

    if (stage.stage === 'payment') {
      const choices = await run.page
        .locator('label:visible')
        .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 12))
        .catch(() => []);
      steps.push('payment_choice');
      await run.audit('payment_choice_reached', { url: run.page.url(), choices: choices.length });
      return { ready: 'payment_choice', choices, url: run.page.url(), steps };
    }

    if (stage.stage === 'contact') {
      const email = options.email ?? options.address.email;
      if (!email) {
        return { ready: 'address', url: run.page.url(), steps, reason: 'the checkout asks for an email and none was given' };
      }
      await run.page.locator('input[type="email"], input[autocomplete="email"], input[name*="email" i]').first().fill(email)
        .then(() => steps.push('contact_filled'))
        .catch(() => undefined);
    }

    if (stage.stage === 'address') {
      try {
        await injectAddress(run, options.address);
        steps.push('address_filled');
      } catch (error) {
        const reason = error instanceof CommerceError ? error.message : 'the address fields could not be filled';
        return { ready: 'address', url: run.page.url(), steps, reason };
      }
      // A one-page checkout has no continue control at all: the address, the
      // shipping method and the payment choice are on the same screen, and the
      // only control below them is the one that pays. What it offers to pay with
      // is the answer, and pressing pay is somebody else's decision.
      const offered = await paymentChoices(run);
      if (offered.length > 0) {
        steps.push('payment_choice');
        await run.audit('payment_choice_reached', { url: run.page.url(), choices: offered.length });
        return { ready: 'payment_choice', choices: offered, url: run.page.url(), steps };
      }
    }

    const pressed = await pressContinue(run);
    if (!pressed) {
      const stage2 = await stageOf(run);
      return {
        ready: 'stuck',
        url: run.page.url(),
        steps,
        reason:
          stage2.stage === 'none'
            ? 'the checkout shows nothing this path knows how to fill and has no control that moves to the next step'
            : `the checkout only offers a ${stage2.stage} step we cannot move past on our own`,
      };
    }
    steps.push(`pressed:${pressed}`);
  }

  const last = await stageOf(run);
  return {
    ready: 'stuck',
    url: run.page.url(),
    steps,
    reason: `the checkout still shows a ${last.stage} step after ${limit} moves`,
  };
}
