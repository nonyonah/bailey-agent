/**
 * Step 1 diagnostic: can a headless Playwright run get from Jumia search to checkout?
 *
 * It writes no order and submits no payment. It prints one JSON verdict so the
 * answer is evidence, not an impression: which stage the run reached, whether
 * the store blocked it, and every artifact it saved.
 *
 *   node scripts/jumia-smoke.ts
 *   node scripts/jumia-smoke.ts --headed --state ~/private/jumia-state.json
 *
 * A session file is a Playwright storageState JSON the owner produced by logging
 * in themselves. This script never types a password.
 */
import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

type Stage = 'home' | 'search' | 'product' | 'cart' | 'checkout' | 'login_required' | 'blocked' | 'failed';

const ALLOWED = [/(^|\.)jumia\.com\.ng$/i, /(^|\.)jumia\.ng$/i];
const BLOCK_MARKERS = [
  'just a moment',
  'attention required',
  'access denied',
  'request rejected',
  'verify you are human',
  'enable javascript and cookies to continue',
  'unusual traffic',
  'captcha',
];

function parse(argv: string[]) {
  const options = {
    headed: argv.includes('--headed'),
    state: '' as string,
    query: 'notebook',
    out: path.join(process.cwd(), 'local', 'jumia-smoke'),
  };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state') options.state = argv[index + 1] ?? '';
    if (argv[index] === '--query') options.query = argv[index + 1] ?? options.query;
    if (argv[index] === '--out') options.out = argv[index + 1] ?? options.out;
  }
  return options;
}

function allowed(raw: string) {
  const host = new URL(raw).hostname;
  return ALLOWED.some((pattern) => pattern.test(host));
}

/** Blocking is judged on what a person would see plus the challenge DOM, never raw script text. */
async function blocked(page: Page, status: number | null, mitigated = '') {
  if (status && [403, 429, 503].includes(status)) return `http ${status}`;
  if (mitigated === 'challenge') return 'cf-mitigated challenge';
  if (/\/sorry\/|access-denied/i.test(page.url())) return `challenge url ${page.url()}`;
  if ((await page.locator('#challenge-form, [data-translate="checking_browser"]').count().catch(() => 0)) > 0) {
    return 'challenge form in dom';
  }
  const visible = (await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')).toLowerCase().slice(0, 20_000);
  const marker = BLOCK_MARKERS.find((value) => visible.includes(value));
  return marker ? `marker "${marker}"` : '';
}

async function firstVisible(page: Page, selectors: string[], timeout = 8_000) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    try {
      await locator.waitFor({ state: 'visible', timeout });
      return locator;
    } catch {
      continue;
    }
  }
  return null;
}

async function shoot(page: Page, out: string, name: string) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false }).catch(() => undefined);
  return file;
}

async function main() {
  const options = parse(process.argv.slice(2));
  await mkdir(options.out, { recursive: true });
  const result: Record<string, unknown> = {
    store: 'jumia',
    provider: 'playwright-local',
    headless: !options.headed,
    session: options.state ? 'provided' : 'anonymous',
    query: options.query,
    started_at: new Date().toISOString(),
    stages: [],
  };
  const timings: Array<{ stage: string; ms: number; url: string; status: number | null }> = [];
  let stage: Stage = 'home';
  let context: BrowserContext | undefined;
  let reason = '';

  const browser = await chromium.launch({ headless: !options.headed });
  try {
    if (options.state) {
      const resolved = options.state.startsWith('~')
        ? path.join(homedir(), options.state.slice(1))
        : options.state;
      context = await browser.newContext({ storageState: resolved });
    } else {
      context = await browser.newContext();
    }
    const page = await context.newPage();
    const mark = async (name: string, status: number | null) => {
      const started = Date.parse(String(result.started_at));
      timings.push({ stage: name, ms: Date.now() - started, url: page.url(), status });
      await shoot(page, options.out, `${timings.length}-${name}`);
    };

    const home = await page.goto('https://www.jumia.com.ng/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const homeStatus = home?.status() ?? null;
    reason = await blocked(page, homeStatus, home?.headers()['cf-mitigated'] ?? '');
    if (!allowed(page.url())) reason ||= `off-allowlist redirect to ${page.url()}`;
    await mark('home', homeStatus);
    if (reason) {
      stage = 'blocked';
      result.stages = timings;
      result.verdict = { stage, blocked: true, reason };
      return result;
    }

    const search = await firstVisible(page, ['input[name="q"]', 'input[type="search"]', '#fi-q', 'input[placeholder*="Search" i]']);
    if (!search) {
      result.verdict = { stage, blocked: false, reason: 'no search field on home page' };
      result.stages = timings;
      return result;
    }
    await search.fill(options.query);
    await search.press('Enter');
    const results = await firstVisible(page, ['article.prd', 'a.core', '[data-catalog]'], 20_000);
    await mark('search', null);
    stage = results ? 'search' : stage;
    if (!results) {
      reason = (await blocked(page, null)) || 'search returned no product grid';
      result.stages = timings;
      result.verdict = { stage, blocked: Boolean(reason.includes('marker') || reason.includes('http')), reason };
      return result;
    }

    await page.locator('a.core').first().click();
    await page.waitForLoadState('domcontentloaded');
    const title = await page.locator('h1').first().innerText().catch(() => '');
    // Price comes from the page's own structured data first, then its visible price node.
    const structured = await page
      .locator('script[type="application/ld+json"]')
      .allInnerTexts()
      .catch(() => [] as string[]);
    const priceOf = (node: Record<string, unknown>): string => {
      const offers = node.offers as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
      const offer = Array.isArray(offers) ? offers[0] : offers;
      if (!offer) return '';
      if (typeof offer.price === 'string') return offer.price;
      if (typeof offer.lowPrice === 'string') return offer.lowPrice;
      return '';
    };
    const walk = (node: unknown): string => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = walk(child);
          if (found) return found;
        }
        return '';
      }
      if (!node || typeof node !== 'object') return '';
      const record = node as Record<string, unknown>;
      if (record['@type'] === 'Product') {
        const found = priceOf(record);
        if (found) return found;
      }
      return walk(record['@graph']);
    };
    let price = '';
    for (const block of structured) {
      try {
        price = walk(JSON.parse(block));
      } catch {
        continue;
      }
      if (price) break;
    }
    price ||= await page.locator('[data-cy="price"], .price').first().innerText().catch(() => '');
    await mark('product', null);
    if (!allowed(page.url())) reason ||= `off-allowlist redirect to ${page.url()}`;
    stage = 'product';
    result.product = { title: title.trim(), price: price.trim(), url: page.url() };

    const cartButton = await firstVisible(
      page,
      ['button[data-cy="add-to-cart"]', 'a[data-cy="add-to-cart"]', 'button:has-text("Add to cart")', 'a:has-text("Add to cart")', 'button:has-text("Buy Now")'],
      6_000,
    );
    if (!cartButton) {
      result.cart = 'no add-to-cart control on the product page';
    } else {
      await cartButton.click().catch(() => undefined);
      await page.waitForTimeout(2_000);
      await mark('added', null);
    }

    await page.goto('https://www.jumia.com.ng/cart/', { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
    await mark('cart', null);
    const cartVisible = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
    const lines = await page
      .locator('[data-cart-item], .card, tbody tr')
      .count()
      .catch(() => 0);
    result.cart = { state: cartVisible.includes('cart is empty') ? 'empty' : 'populated', rows: lines };
    stage = 'cart';

    const checkout = await firstVisible(
      page,
      ['button:has-text("Checkout")', 'a:has-text("Checkout")', 'button[data-cy="checkout"]', 'a[data-cy="checkout"]'],
      6_000,
    );
    if (!checkout) {
      result.checkout = 'no checkout control in cart';
      result.stages = timings;
      result.verdict = { stage, blocked: false, reason: 'cart has no checkout control' };
      return result;
    }
    await checkout.click().catch(() => undefined);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(3_000);
    await mark('checkout', null);

    const landing = page.url();
    const body = (await page.content().catch(() => '')).toLowerCase();
    const loginWall = /\/customer\/login|\/login|signin|sign-in/i.test(landing) || (body.includes('log in') && body.includes('password'));
    const blockNow = await blocked(page, null);
    // Which checkout fields the page exposes, by name only: never a value.
    result.checkout_fields = await page
      .locator('input, select')
      .evaluateAll((nodes) =>
        nodes
          .map((node) => (node as HTMLInputElement).name || (node as HTMLInputElement).id || '')
          .filter(Boolean)
          .slice(0, 40),
      )
      .catch(() => [] as string[]);
    if (!allowed(landing)) {
      stage = 'blocked';
      reason = `off-allowlist redirect to ${landing}`;
    } else if (blockNow) {
      stage = 'blocked';
      reason = blockNow;
    } else if (loginWall) {
      stage = 'login_required';
      reason = 'checkout requires a signed-in session';
    } else {
      stage = 'checkout';
    }
    result.checkout_landing = landing;
    result.stages = timings;
    result.verdict = { stage, blocked: Boolean(blockNow || reason.startsWith('off-allowlist')), reason };
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] ?? '' : 'unknown error';
    result.stages = timings;
    result.verdict = { stage: 'failed', blocked: false, reason: message };
    return result;
  } finally {
    result.finished_at = new Date().toISOString();
    await context?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    const file = path.join(options.out, 'result.json');
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
    result.result_file = file;
    console.log(JSON.stringify(result, null, 2));
  }
}

const verdict = await main();
process.exitCode = (verdict.verdict as { stage?: string } | undefined)?.stage === 'failed' ? 1 : 0;
