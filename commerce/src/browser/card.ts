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

async function firstVisible(run: Run, selectors: readonly string[]): Promise<string | null> {
  for (const selector of selectors) {
    const locator = run.page.locator(selector).first();
    const count = await locator.count().catch(() => 0);
    if (count === 0) continue;
    const visible = await locator.isVisible().catch(() => false);
    if (visible) return selector;
  }
  return null;
}

async function type(run: Run, selector: string, value: string): Promise<void> {
  const locator = run.page.locator(selector).first();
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

  if (!number || !cvc || (!combined && (!month || !year))) {
    await run.audit('card_injection_refused', {
      rail: 'card_vault',
      missing: [!number ? 'number' : '', !cvc ? 'cvc' : '', !combined && !month ? 'expiry_month' : '', !combined && !year ? 'expiry_year' : '']
        .filter(Boolean)
        .join(','),
    });
    throw new CommerceError('merchant_unsupported', 'this checkout has no card fields we can fill; pay it by transfer or hand it to the person');
  }

  const filled: string[] = [];
  await type(run, number, card.number);
  filled.push('number');

  if (combined) {
    await type(run, combined, `${card.expMonth}/${card.expYear}`);
    filled.push('expiry');
  } else {
    await type(run, month as string, card.expMonth);
    await type(run, year as string, card.expYear);
    filled.push('expiry_month', 'expiry_year');
  }

  await type(run, cvc, card.cvc);
  filled.push('cvc');

  const holder = await firstVisible(run, selectors.name);
  if (holder) {
    // The name on the card is the person's, and the vault states it; we never invent one.
    filled.push('name_present');
  }

  // Field names only. The values are in the page and nowhere else.
  await run.audit('card_injected', { rail: 'card_vault', fields: filled.join(','), name_field: holder ? 'present' : 'absent' });
  return { filled, expiryCombined: Boolean(combined) };
}
