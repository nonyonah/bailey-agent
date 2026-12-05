/**
 * Typing a vaulted card into a merchant's own checkout fields.
 *
 * The placeholder is a stand-in the vault asked us to type; the processor replaces
 * it with the real credential. This module is the only place a placeholder touches
 * a page, and it reads nothing back: no value is returned, none is logged, and the
 * audit line names the fields it filled, never their contents.
 *
 * Selectors are the HTML autofill tokens first, because every checkout that wants
 * autofill to work uses them; the name and id fallbacks cover stores that do not.
 */
import type { Run } from './session.ts';
import { CommerceError } from '../core/errors.ts';
import type { PlaceholderCard } from '../payments/vault.ts';

export interface CardSelectors {
  readonly number: readonly string[];
  readonly expiry: readonly string[];
  readonly expiryMonth: readonly string[];
  readonly expiryYear: readonly string[];
  readonly cvc: readonly string[];
  readonly name: readonly string[];
}

export const CARD_SELECTORS: CardSelectors = {
  number: [
    'input[autocomplete="cc-number"]',
    'input[name="cardnumber"]',
    'input[name*="card-number" i]',
    'input[id*="cardnumber" i]',
    'input[data-e2e="card-number"]',
  ],
  expiry: ['input[autocomplete="cc-exp"]', 'input[name*="expiry" i]', 'input[id*="expiry" i]'],
  expiryMonth: ['select[autocomplete="cc-exp-month"]', 'input[autocomplete="cc-exp-month"]', 'select[name*="exp-month" i]'],
  expiryYear: ['select[autocomplete="cc-exp-year"]', 'input[autocomplete="cc-exp-year"]', 'select[name*="exp-year" i]'],
  cvc: ['input[autocomplete="cc-csc"]', 'input[name*="cvc" i]', 'input[id*="cvv" i]', 'input[name*="security-code" i]'],
  name: ['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]'],
};

export interface InjectionReport {
  /** Field names only: never what was typed into them. */
  readonly filled: string[];
  /** True when the expiry went into one field rather than two. */
  readonly expiryCombined: boolean;
}

/** A page or one of its frames: a hosted card form lives in the processor's iframe. */
type Scope = Run['page'] | ReturnType<Run['page']['frames']>[number];

/** The page first, then every frame: a checkout may put the card form behind an iframe. */
function scopes(run: Run): Scope[] {
  const main = run.page;
  return [main, ...run.page.frames().filter((frame) => frame !== main.mainFrame())];
}

async function firstVisible(run: Run, selectors: readonly string[]): Promise<{ scope: Scope; selector: string } | null> {
  for (const scope of scopes(run)) {
    for (const selector of selectors) {
      const locator = scope.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (count === 0) continue;
      const visible = await locator.isVisible().catch(() => false);
      if (visible) return { scope, selector };
    }
  }
  return null;
}

/** True when the checkout itself says the field cannot be left empty. */
async function isRequired(scope: Scope, selector: string): Promise<boolean> {
  return scope
    .locator(selector)
    .first()
    .evaluate((node) => (node as HTMLInputElement).required === true || node.getAttribute('aria-required') === 'true')
    .catch(() => false);
}

async function type(scope: Scope, selector: string, value: string): Promise<void> {
  const locator = scope.locator(selector).first();
  const tag = await locator.evaluate((node) => node.tagName.toLowerCase());
  if (tag === 'select') await locator.selectOption({ label: value }).catch(() => locator.selectOption(value));
  else await locator.fill(value);
}

/**
 * Fills the card fields on the page in front of us. Refuses rather than half-filling:
 * a checkout missing any of number, expiry or cvc is not one we can pay on, and a
 * person must be told so instead of watching a form hang.
 */
export async function injectCard(
  run: Run,
  card: PlaceholderCard,
  options: { selectors?: CardSelectors } = {},
): Promise<InjectionReport> {
  const selectors = options.selectors ?? CARD_SELECTORS;
  const number = await firstVisible(run, selectors.number);
  const cvc = await firstVisible(run, selectors.cvc);
  const combined = await firstVisible(run, selectors.expiry);
  const month = combined ? null : await firstVisible(run, selectors.expiryMonth);
  const year = combined ? null : await firstVisible(run, selectors.expiryYear);
  const holder = await firstVisible(run, selectors.name);
  // A required name we cannot supply is settled before anything is typed, not after:
  // a card number left in a form we then abandon is worse than a form we never touched.
  const nameMissing = holder !== null && !card.name && (await isRequired(holder.scope, holder.selector));

  if (!number || !cvc || (!combined && (!month || !year)) || nameMissing) {
    await run.audit('card_injection_refused', {
      rail: 'card_vault',
      missing: [
        !number ? 'number' : '',
        !cvc ? 'cvc' : '',
        !combined && !month ? 'expiry_month' : '',
        !combined && !year ? 'expiry_year' : '',
        nameMissing ? 'name' : '',
      ]
        .filter(Boolean)
        .join(','),
    });
    throw new CommerceError(
      'merchant_unsupported',
      nameMissing
        ? 'this checkout requires the cardholder name and the vault did not issue one; pay it by transfer or hand it to the person'
        : 'this checkout has no card fields we can fill; pay it by transfer or hand it to the person',
    );
  }

  const filled: string[] = [];
  await type(number.scope, number.selector, card.number);
  filled.push('number');

  // One expiry field takes MM/YY, never the four-digit year: a card form that wants
  // MM/YY reads "12/2028" as a malformed date and the checkout fails after submit.
  const shortYear = card.expYear.length === 4 ? card.expYear.slice(-2) : card.expYear;
  if (combined) {
    await type(combined.scope, combined.selector, `${card.expMonth}/${shortYear}`);
    filled.push('expiry');
  } else {
    await type((month as { scope: Scope; selector: string }).scope, (month as { scope: Scope; selector: string }).selector, card.expMonth);
    await type((year as { scope: Scope; selector: string }).scope, (year as { scope: Scope; selector: string }).selector, shortYear);
    filled.push('expiry_month', 'expiry_year');
  }

  await type(cvc.scope, cvc.selector, card.cvc);
  filled.push('cvc');

  // The name on the card is the person's; the vault states it or nobody does, and we
  // never invent one. What happened to the field is recorded as what happened.
  if (holder !== null && card.name) {
    await type(holder.scope, holder.selector, card.name);
    filled.push('name');
  }

  // Field names only. The values are in the page and nowhere else.
  await run.audit('card_injected', {
    rail: 'card_vault',
    fields: filled.join(','),
    name_field: holder === null ? 'absent' : card.name ? 'filled' : 'unfilled_optional',
  });
  return { filled, expiryCombined: Boolean(combined) };
}
