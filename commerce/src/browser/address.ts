/**
 * Typing a delivery address into a merchant's own checkout fields.
 *
 * The selectors are the HTML autofill tokens first, because every checkout that
 * wants autofill to work uses them; the name and id fallbacks cover stores that
 * do not. Nothing is read back and nothing is invented: a field the checkout
 * does not have is left alone, and a checkout with no street or city field is not
 * one we can fill.
 */
import type { Run } from './session.ts';
import { CommerceError } from '../core/errors.ts';
import type { DeliveryAddress } from '../core/address.ts';

export interface AddressSelectors {
  readonly name: readonly string[];
  readonly firstName: readonly string[];
  readonly lastName: readonly string[];
  readonly email: readonly string[];
  readonly phone: readonly string[];
  readonly street: readonly string[];
  readonly extended: readonly string[];
  readonly city: readonly string[];
  readonly region: readonly string[];
  readonly postal: readonly string[];
  readonly country: readonly string[];
}

export const ADDRESS_SELECTORS: AddressSelectors = {
  // Shopify states the autofill token with its section in front of it
  // (`shipping given-name`), so every token is matched by its ending.
  name: ['input[autocomplete$="name"]', 'input[name="name" i]', 'input[name*="full-name" i]'],
  firstName: ['input[autocomplete$="given-name"]', 'input[name*="first" i]'],
  lastName: ['input[autocomplete$="family-name"]', 'input[name*="last" i]'],
  email: ['input[autocomplete$="email"]', 'input[type="email"]', 'input[name*="email" i]'],
  phone: ['input[autocomplete$="tel"]', 'input[type="tel"]', 'input[name*="phone" i]'],
  street: ['input[autocomplete$="address-line1"]', 'input[name*="address1" i]', 'input[name*="address" i]'],
  extended: ['input[autocomplete$="address-line2"]', 'input[name*="address2" i]'],
  city: ['input[autocomplete$="address-level2"]', 'input[name*="city" i]', 'input[name*="town" i]'],
  region: [
    'select[autocomplete$="address-level1"]',
    'input[autocomplete$="address-level1"]',
    'select[name="zone" i]',
    'select[id*="zone" i]',
    'select[name*="province" i]',
    'select[name*="state" i]',
  ],
  postal: ['input[autocomplete$="postal-code"]', 'input[name*="zip" i]', 'input[name*="postal" i]'],
  country: ['select[autocomplete$="country"]', 'select[name*="country" i]', 'input[autocomplete$="country"]'],
};

export interface AddressReport {
  /** Field names only, the way the card filler reports: never the values. */
  readonly filled: string[];
  /** Fields the checkout wanted and the address could not name. */
  readonly skipped: string[];
}

type Scope = Run['page'] | ReturnType<Run['page']['frames']>[number];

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

async function typeInto(scope: Scope, selector: string, value: string): Promise<void> {
  const locator = scope.locator(selector).first();
  const tag = await locator.evaluate((node) => node.tagName.toLowerCase()).catch(() => 'input');
  if (tag === 'select') {
    // A country select states names or codes, and a state select differs per store,
    // so the label is tried first and the value second.
    await locator.selectOption({ label: value }).catch(() => locator.selectOption(value));
    return;
  }
  await locator.fill(value);
}

/**
 * Fill what the checkout asks for. The street and the city are the two fields an
 * order cannot be delivered without; a checkout missing either is one we refuse
 * rather than half-fill.
 */
export async function injectAddress(
  run: Run,
  address: DeliveryAddress,
  options: { selectors?: AddressSelectors } = {},
): Promise<AddressReport> {
  const selectors = options.selectors ?? ADDRESS_SELECTORS;
  const street = await firstVisible(run, selectors.street);
  const city = await firstVisible(run, selectors.city);
  if (!street || !city) {
    await run.audit('address_injection_refused', {
      missing: [!street ? 'street' : '', !city ? 'city' : ''].filter(Boolean).join(','),
    });
    throw new CommerceError(
      'merchant_unsupported',
      'this checkout has no street and city fields we can fill; the person has to enter the address themselves',
    );
  }

  const filled: string[] = [];
  const skipped: string[] = [];
  const fill = async (field: keyof AddressSelectors, value: string | undefined): Promise<void> => {
    if (!value) {
      skipped.push(field);
      return;
    }
    const found = await firstVisible(run, selectors[field]);
    if (!found) {
      skipped.push(field);
      return;
    }
    await typeInto(found.scope, found.selector, value);
    filled.push(field);
  };

  const space = address.name.lastIndexOf(' ');
  const first = space > 0 ? address.name.slice(0, space) : address.name;
  const last = space > 0 ? address.name.slice(space + 1) : '';

  await fill('name', address.name);
  await fill('firstName', first);
  await fill('lastName', last || undefined);
  await fill('email', address.email);
  await fill('phone', address.phone);
  await fill('street', address.street);
  await fill('extended', address.extended);
  await fill('city', address.city);
  await fill('region', address.state);
  await fill('postal', address.postalCode);
  await fill('country', address.country);

  // Field names only: the values are in the page and nowhere else.
  await run.audit('address_injected', { fields: filled.join(','), skipped: skipped.join(',') });
  return { filled, skipped };
}
