/**
 * Chowdeck's website, read as the person would read it.
 *
 * The store at chowdeck.com/store is a real cart and a real checkout, and it is
 * the only place a card can pay for a Chowdeck order: the MCP can price a cart
 * but has no way to add a payment method, so a card is a browser surface or it is
 * nothing. Everything here works as a guest — the store asks for a delivery
 * address it can geocode, keeps the cart client-side, and only wants a phone at
 * the checkout — so a cart can be priced without anyone signed in.
 *
 * What a guest cannot do is pay: the checkout's phone step answers with a security
 * check, and the account's own payment methods live behind a sign-in. That wall is
 * named here rather than smoothed over, because the caller has to hand it to the
 * person instead of guessing what is behind it.
 */
import type { Run } from '../../browser/session.ts';
import { CommerceError } from '../../core/errors.ts';
import { parseMoney, type Money } from '../../core/money.ts';

export const CHOWDECK_WEB_ORIGIN = 'https://chowdeck.com';
export const CHOWDECK_WEB_ALLOWLIST = ['chowdeck.com', 'www.chowdeck.com'] as const;
export const CHOWDECK_STORE_PATH = '/store';

/** Page segments under `/store` that are not a vendor page. */
const NOT_A_VENDOR = new Set(['search', 'section', 'checkout', 'support', 'login', 'signup', 'vendor', 'cuisines', 'favourites']);

export interface WebOptions {
  readonly origin?: string;
  readonly timeoutMs?: number;
  /** The shelf a supermarket files an item under; the page shows one shelf at a time. */
  readonly category?: string;
}

export interface WebAddress {
  readonly pretty: string;
  /** The store's own id for the place it geocoded, null before it answers. */
  readonly id: number | null;
}

/** What the checkout page states, and what it is still waiting for. */
export interface WebCheckout {
  readonly vendor: string | null;
  readonly items: number | null;
  readonly subtotal: Money | null;
  readonly delivery: Money | null;
  readonly service: Money | null;
  readonly total: Money | null;
  /** What stands between this page and a payment, as the page says it. */
  readonly wall: 'login' | 'phone' | 'none';
  /** Payment methods the checkout offers, when it offers any. */
  readonly paymentOptions: readonly string[];
  /** A refusal in the page's own words, such as a failed security check. */
  readonly blocked: string | null;
}

const MONEY_LINE = /^₦\s?([\d,]+(?:\.\d+)?)$/;
const AMOUNT_IN_TEXT = /₦\s?[\d,]+/;

function naira(text: string): Money | null {
  const clean = text.replace(/[₦,\s]/g, '');
  if (clean === '') return null;
  // A stated zero is a fee the store waived, which parseMoney refuses to represent.
  if (/^0+(\.0+)?$/.test(clean)) return { currency: 'NGN', units: 0 };
  try {
    return parseMoney(clean, 'NGN');
  } catch {
    return null;
  }
}

/**
 * The totals a checkout page states, read by label rather than by position: the
 * summary lists a label with the amount under it, and `Total` is the last word.
 */
export function parseCheckout(text: string): WebCheckout {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const labelled = new Map<string, Money>();
  let items: number | null = null;
  let vendor: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const count = /^(\d{1,3})\s+items?$/i.exec(line);
    if (count) {
      items = Number(count[1]);
      // The summary names the vendor directly above the item count.
      const above = lines[index - 1];
      if (vendor === null && above !== undefined && above !== '' && !MONEY_LINE.test(above)) vendor = above;
      continue;
    }
    const key = /^sub-?total/i.test(line)
      ? 'subtotal'
      : /^delivery\s+fee/i.test(line)
        ? 'delivery'
        : /^service\s+fee/i.test(line)
          ? 'service'
          : /^total$/i.test(line)
            ? 'total'
            : null;
    if (key === null || labelled.has(key)) continue;
    // The amount sits on the line below its label; the first money line wins.
    for (let next = index + 1; next < Math.min(index + 3, lines.length); next += 1) {
      const amount = MONEY_LINE.exec(lines[next] as string);
      if (!amount) continue;
      const money = naira(String(amount[1]));
      if (money !== null) labelled.set(key, money);
      break;
    }
  }
  const paymentOptions = lines.filter((line) => /^(pay with card|card|wallet|chowpass|bank transfer|pay on delivery|transfer)$/i.test(line));
  const blockedLine = /security check failed[^\n]*/i.exec(text);
  const wall: WebCheckout['wall'] = /create an account or log in|log in to continue|login to continue/i.test(text)
    ? 'login'
    : /phone number/i.test(text) && paymentOptions.length === 0
      ? 'phone'
      : 'none';
  return {
    vendor,
    items,
    subtotal: labelled.get('subtotal') ?? null,
    delivery: labelled.get('delivery') ?? null,
    service: labelled.get('service') ?? null,
    total: labelled.get('total') ?? null,
    wall,
    paymentOptions: [...new Set(paymentOptions)],
    blocked: blockedLine ? blockedLine[0].replace(/\s+/g, ' ').trim() : null,
  };
}

/** The vendor pages a search result linked to, in the order the store ranked them. */
export function vendorPaths(hrefs: readonly string[]): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const href of hrefs) {
    const path = href.startsWith('http') ? new URL(href).pathname : href;
    const segments = path.split('/').filter((segment) => segment !== '');
    if (segments.length !== 4 || segments[0] !== 'store') continue;
    if (NOT_A_VENDOR.has(segments[1] as string)) continue;
    if (seeing(seen, path)) found.push(path);
  }
  return found;
}

function seeing(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function sameAddress(a: string, b: string): boolean {
  const clean = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const left = clean(a);
  const right = clean(b);
  return left !== '' && right !== '' && (left.startsWith(right) || right.startsWith(left) || left.includes(right));
}

/** The address the store is currently pricing against, or null before one is set. */
export async function readWebAddress(run: Run): Promise<WebAddress | null> {
  const stored = await run.page.evaluate(() => {
    const raw = window.localStorage.getItem('customer_address');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { id?: number; pretty_name?: string; street?: string };
      return { id: typeof parsed.id === 'number' ? parsed.id : null, pretty: String(parsed.pretty_name ?? parsed.street ?? '') };
    } catch {
      return null;
    }
  });
  return stored === null || stored.pretty === '' ? null : stored;
}

/**
 * The address the store prices against. The person's own address is typed in and
 * the store geocodes it — that geocode is what decides which vendors deliver, so
 * it is the store's answer that is used and never one assembled here.
 */
export async function setWebAddress(run: Run, address: string, options: WebOptions = {}): Promise<WebAddress> {
  const origin = (options.origin ?? CHOWDECK_WEB_ORIGIN).replace(/\/$/, '');
  const timeout = options.timeoutMs ?? 20_000;
  const page = run.page;
  await run.open(`${origin}${CHOWDECK_STORE_PATH}`);
  const current = await readWebAddress(run);
  if (current !== null && sameAddress(current.pretty, address)) return current;

  const control = page.getByRole('button', { name: /select an address|delivery to/i }).first();
  // The store draws its address control after the page hydrates, so a cold load
  // needs the wait rather than an immediate count.
  const offered = await page
    .waitForFunction(
      () => Array.from(document.querySelectorAll('button')).some((button) => /select an address|delivery to/i.test(button.textContent ?? '')),
      undefined,
      { timeout },
    )
    .then(() => true)
    .catch(() => false);
  if (!offered || (await control.count().catch(() => 0)) === 0) {
    throw new CommerceError('store_unavailable', 'the Chowdeck store did not offer an address to change');
  }
  await control.click({ timeout });
  const box = page.locator('input[placeholder="Enter a new address"]').first();
  await box.waitFor({ state: 'visible', timeout }).catch(() => undefined);
  if ((await box.count().catch(() => 0)) === 0) {
    throw new CommerceError('merchant_unsupported', 'the store did not draw an address search');
  }
  await box.fill(address, { timeout });
  const drew = await page
    .waitForFunction(() => document.querySelectorAll('span.flex-1').length > 0, undefined, { timeout })
    .then(() => true)
    .catch(() => false);
  if (!drew) {
    await run.audit('address_unmatched', { address });
    throw new CommerceError('not_found', 'Chowdeck could not find that delivery address; a street and area are what it geocodes', {
      address,
    });
  }
  await page.locator('span.flex-1').first().click({ timeout });
  const save = page.getByRole('button', { name: /save new address/i }).first();
  if ((await save.count().catch(() => 0)) > 0) await save.click({ timeout }).catch(() => undefined);
  const applied = await page
    .waitForFunction(() => window.localStorage.getItem('customer_address') !== null, undefined, { timeout })
    .then(() => true)
    .catch(() => false);
  const settled = await readWebAddress(run);
  if (!applied || settled === null) {
    await run.audit('address_not_applied', { address });
    throw new CommerceError('store_unavailable', 'the store did not keep the address it was given', { address });
  }
  await run.audit('address_set', { id: settled.id, pretty: settled.pretty.slice(0, 80) });
  return settled;
}

/** The vendor pages the store returned for a query, best first. */
export async function searchWebVendors(run: Run, query: string, options: WebOptions = {}): Promise<string[]> {
  const origin = (options.origin ?? CHOWDECK_WEB_ORIGIN).replace(/\/$/, '');
  const timeout = options.timeoutMs ?? 20_000;
  await run.open(`${origin}${CHOWDECK_STORE_PATH}/search?q=${encodeURIComponent(query)}`);
  await run.page
    .waitForFunction(
      () => Array.from(document.querySelectorAll('a[href]')).some((anchor) => /\/store\/[^/]+\/[^/]+\/[^/]+/.test(anchor.getAttribute('href') ?? '')),
      undefined,
      { timeout },
    )
    .catch(() => undefined);
  const hrefs = (await run.page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href]')).map((anchor) => anchor.getAttribute('href') ?? ''),
  )) as string[];
  return vendorPaths(hrefs).map((path) => `${origin}${path}`);
}

/**
 * The item, added on its own vendor page. The name is matched case-insensitively
 * and whole, because the page holds a card per dish and two dishes can share a
 * word — and the card is the smallest box holding both the name and an Add.
 */
export async function addWebItem(run: Run, productName: string, quantity: number, options: WebOptions = {}): Promise<boolean> {
  const timeout = options.timeoutMs ?? 20_000;
  const page = run.page;
  if (quantity < 1) return false;

  // A supermarket shows one shelf at a time, so the chip it filed the item under is
  // opened first; without it the card is simply not on the page.
  const category = options.category?.trim() ?? '';
  if (category !== '') {
    const pattern = category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The shelf chips draw with the page, so the chip is waited for before it is
    // pressed; a page that has not drawn them yet simply has no chips to press.
    await page
      .waitForFunction(
        (source) => Array.from(document.querySelectorAll('button')).some((button) => new RegExp(source, 'i').test(button.textContent ?? '')),
        pattern,
        { timeout },
      )
      .catch(() => undefined);
    const chip = page.getByRole('button', { name: new RegExp(pattern, 'i') }).first();
    if ((await chip.count().catch(() => 0)) > 0) {
      await chip.scrollIntoViewIfNeeded({ timeout }).catch(() => undefined);
      await chip.click({ timeout }).catch(() => undefined);
      await page.waitForTimeout(2_500);
    }
  }

  // The shelf draws after the page settles, so the name is waited for before the
  // card is looked for; a supermarket can take several seconds to render its grid.
  await page
    .waitForFunction((name) => (document.body.innerText ?? '').toUpperCase().includes(name), productName.toUpperCase(), { timeout })
    .catch(() => undefined);

  // A menu card that carries its own Add button: a restaurant's dishes.
  const card = page
    .locator('div')
    .filter({ has: page.getByRole('button', { name: 'Add', exact: true }) })
    .filter({ hasText: productName })
    .last();
  if ((await card.count().catch(() => 0)) > 0) {
    await card.getByRole('button', { name: 'Add', exact: true }).first().click({ timeout });
    for (let step = 1; step < quantity; step += 1) {
      const more = card.getByRole('button', { name: /^[+＋]$/ }).first();
      if ((await more.count().catch(() => 0)) === 0) {
        throw new CommerceError('merchant_unsupported', 'the store did not offer a way past the first of this item');
      }
      await more.click({ timeout });
    }
    await run.audit('web_item_added', { product: productName.slice(0, 60), quantity, via: 'menu' });
    return true;
  }

  // A shelf card: a supermarket's product opens its own sheet, and the sheet is
  // where the quantity and the add live. The sheet closes after each add, so the
  // quantity is reached one add at a time rather than through a stepper whose
  // markup is not named.
  // The sheet adds one, and the card's own increment raises it from there. The
  // increment is watched against the cart rather than counted, because the first
  // press after the sheet closes is swallowed while the card redraws.
  const shelf = page.locator('div.cursor-pointer').filter({ hasText: productName }).last();
  if ((await shelf.count().catch(() => 0)) === 0) return false;
  await shelf.click({ timeout }).catch(() => undefined);
  const dialog = page.locator('[role="dialog"]').filter({ hasText: productName }).last();
  const opened = await dialog.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
  if (!opened) return false;
  const add = dialog.getByRole('button', { name: /add to cart/i }).first();
  if ((await add.count().catch(() => 0)) === 0) return false;
  await add.click({ timeout });
  await page.waitForTimeout(1_200);
  if (quantity === 1) {
    await run.audit('web_item_added', { product: productName.slice(0, 60), quantity, via: 'shelf' });
    return true;
  }

  const total = async () => (await readWebCart(run)).subtotal?.units ?? null;
  let reached = 1;
  let seen = await total();
  const attempts = (quantity - 1) * 4 + 4;
  for (let step = 0; step < attempts && reached < quantity; step += 1) {
    const more = page.locator('div.cursor-pointer').filter({ hasText: productName }).last().locator('button').last();
    if ((await more.count().catch(() => 0)) === 0) break;
    await more.click({ timeout }).catch(() => undefined);
    await page.waitForTimeout(1_200);
    const now = await total();
    if (now !== null && (seen === null || now > seen)) {
      reached += 1;
      seen = now;
    }
  }
  if (reached < quantity) {
    throw new CommerceError('merchant_unsupported', `the store took ${reached} of ${quantity} of this item and offered no more`, {
      product: productName.slice(0, 60),
    });
  }
  await run.audit('web_item_added', { product: productName.slice(0, 60), quantity, via: 'shelf' });
  return true;
}

/**
 * Empty the cart the store is holding.
 *
 * The cart lives in the browser profile, so a cart from an earlier run is still
 * there. Filling a basket on top of it would price someone else's shopping, which
 * is why every basket starts by clearing.
 */
export async function clearWebCart(run: Run, options: WebOptions = {}): Promise<boolean> {
  const timeout = options.timeoutMs ?? 20_000;
  const page = run.page;
  const clear = page.getByRole('button', { name: /^clear cart$/i }).first();
  if ((await clear.count().catch(() => 0)) === 0) return false;
  await clear.click({ timeout }).catch(() => undefined);
  const confirm = page.getByRole('button', { name: /^(yes, )?clear( cart)?$|^remove all$/i }).last();
  if ((await confirm.count().catch(() => 0)) > 0) await confirm.click({ timeout }).catch(() => undefined);
  const emptied = await page
    .waitForFunction(() => /your cart is empty|cart is empty/i.test(document.body.innerText ?? ''), undefined, { timeout })
    .then(() => true)
    .catch(() => false);
  await run.audit('web_cart_cleared', { emptied });
  return emptied;
}

/** The cart drawer, with whatever it is holding, as text. */
export async function readWebCart(run: Run): Promise<{ text: string; subtotal: Money | null; empty: boolean }> {
  const text = (await run.page.evaluate(() => (document.body.innerText ?? '').replace(/\n{2,}/g, '\n'))) as string;
  const subtotal = /subtotal\s*₦\s?([\d,]+(?:\.\d+)?)/i.exec(text.replace(/subtotal\s*\n?\s*/gi, 'subtotal '));
  return {
    text,
    subtotal: subtotal ? naira(String(subtotal[1])) : null,
    empty: /your cart is empty|cart is empty|₦0\s*$/m.test(text) && subtotal === null,
  };
}

/**
 * The checkout page, reached from the cart. A cart with nothing in it cannot go
 * further, and the page says so rather than being invented here.
 */
export async function openWebCheckout(run: Run, options: WebOptions = {}): Promise<WebCheckout> {
  const origin = (options.origin ?? CHOWDECK_WEB_ORIGIN).replace(/\/$/, '');
  const timeout = options.timeoutMs ?? 25_000;
  const page = run.page;
  const go = page.getByRole('button', { name: /^continue to checkout$/i }).first();
  if ((await go.count().catch(() => 0)) > 0) {
    await go.click({ timeout }).catch(async () => {
      await run.open(`${origin}${CHOWDECK_STORE_PATH}/checkout`);
    });
  } else {
    await run.open(`${origin}${CHOWDECK_STORE_PATH}/checkout`);
  }
  await page
    .waitForFunction(
      (pattern) => new RegExp(pattern).test(document.body.innerText ?? ''),
      'Checkout[\\s\\S]*(Sub-total|Total|PHONE NUMBER|Create an account)',
      { timeout },
    )
    .catch(() => undefined);
  let text = (await page.evaluate(() => document.body.innerText ?? '')) as string;
  let checkout = parseCheckout(text);
  // A supermarket's checkout draws its summary after the page settles; when the
  // first read states no total, the money is waited for and the page read again.
  if (checkout.total === null) {
    await page
      .waitForFunction(() => /total\s*\n?\s*₦/i.test(document.body.innerText ?? ''), undefined, { timeout })
      .catch(() => undefined);
    text = (await page.evaluate(() => document.body.innerText ?? '')) as string;
    checkout = parseCheckout(text);
  }
  await run.audit('web_checkout_read', {
    url: page.url(),
    total: checkout.total?.units ?? null,
    items: checkout.items,
    wall: checkout.wall,
  });
  return checkout;
}

/**
 * The order PIN a store shows once it has taken the money.
 *
 * Chowdeck hands the person a short numeric PIN that the rider asks for at the
 * door, and it is shown on the order page after payment. It is read from the page
 * and never invented: a page that states no PIN answers null, and the caller says
 * so rather than guessing four digits.
 */
export function parseOrderPin(text: string): string | null {
  const labelled = /(?:delivery|order|drop-?off)\s*(?:pin|code)\s*[:#-]?\s*(\d{4,6})/i.exec(text);
  if (labelled) return labelled[1] as string;
  const bare = /\bpin\b\s*[:#-]?\s*(\d{4,6})/i.exec(text);
  return bare ? (bare[1] as string) : null;
}

/** The PIN on the page the store landed on after paying, or null when it shows none. */
export async function readOrderPin(run: Run): Promise<string | null> {
  const marked = await run.page
    .locator('[data-order-pin], [data-delivery-pin], [data-test-id="order-pin"]')
    .first()
    .textContent()
    .catch(() => null);
  if (marked !== null) {
    const fromMarked = parseOrderPin(marked) ?? (/^\s*(\d{4,6})\s*$/.exec(marked)?.[1] ?? null);
    if (fromMarked !== null) return fromMarked;
  }
  const text = (await run.page.evaluate(() => document.body.innerText ?? '').catch(() => '')) as string;
  return parseOrderPin(text);
}

/** Does the checkout page state a total at all, or is it still drawing? */
export function hasTotal(checkout: WebCheckout): boolean {
  return checkout.total !== null && AMOUNT_IN_TEXT.test(`₦${checkout.total.units}`);
}
