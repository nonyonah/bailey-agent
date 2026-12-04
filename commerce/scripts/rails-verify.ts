/**
 * Live check of the transfer rails against the processors' own sandboxes.
 *
 * It asks Paystack's charge API and Flutterwave's charges API for a bank-transfer
 * instruction for exactly ₦5,000, prints what came back, and then asks each
 * processor what became of it. It never pays, never places an order and never
 * touches a live key: a transfer instruction simply expires.
 *
 *   node scripts/rails-verify.ts
 *   node scripts/rails-verify.ts --page   # also record why the hosted checkout pages cannot be read
 *
 * The page step is kept because it is the evidence for the design: Paystack's
 * hosted checkout answers a headless browser with a Cloudflare bot check, and
 * Flutterwave's shows no account details in its DOM.
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  BankTransferRail,
  FlutterwaveRail,
  PaystackRail,
  extractTransfer,
  type PaymentOutcome,
  type TransferDetails,
} from '../src/payments/rails.ts';
import { parseMoney, type Money } from '../src/core/money.ts';

const AMOUNT = 5000;
const amount: Money = parseMoney(String(AMOUNT), 'NGN');

function masked(details: TransferDetails) {
  const tail = details.accountNumber.slice(-3);
  return {
    rail: details.rail,
    bank: details.bank,
    accountName: details.accountName,
    accountNumber: `•••••••${tail}`,
    amount: details.amount,
    reference: details.reference,
    expiresAt: details.expiresAt ? new Date(details.expiresAt).toISOString() : null,
  };
}

async function railChecks() {
  const out: Record<string, unknown> = {};
  const rails = [new PaystackRail(), new FlutterwaveRail()];
  for (const rail of rails) {
    const reference = `railsverify-${rail.id}-${Date.now()}`;
    const entry: Record<string, unknown> = { reference };
    try {
      const details = await rail.createTransfer({
        reference,
        amount,
        customer: { email: 'rails-verify@example.com', name: 'Rails Verify', phone: '08000000000' },
      });
      entry.transfer = masked(details);
      entry.amount_matches_quote = details.amount.units === amount.units;
      entry.has_bank = details.bank.length > 0;
      entry.has_account_name = details.accountName !== null;
      entry.expires_in_minutes = details.expiresAt === null ? null : Math.round((details.expiresAt - Date.now()) / 60_000);
      const first: PaymentOutcome = await rail.watch(reference, amount);
      entry.watch_now = first;
      await new Promise((resolve) => setTimeout(resolve, 4000));
      entry.watch_after_4s = await rail.watch(reference, amount);
    } catch (error) {
      entry.error = (error as Error).message;
      entry.code = (error as { code?: string }).code ?? null;
    }
    out[rail.id] = entry;
  }
  return out;
}

async function pageChecks(outDir: string) {
  const findings: Record<string, unknown> = {};
  const rail = new BankTransferRail();
  const attempts: Array<[string, string]> = [];
  if (process.env.PAYSTACK_SECRET_KEY && process.env.PAYSTACK_SECRET_KEY.startsWith('sk_test_')) {
    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'rails-verify@example.com', amount: AMOUNT * 100, currency: 'NGN', channels: ['bank_transfer'] }),
    });
    const body = (await response.json().catch(() => null)) as any;
    const url = body?.data?.authorization_url;
    if (typeof url === 'string') attempts.push(['paystack', url]);
  }
  const browser = await chromium.launch({ headless: true });
  try {
    for (const [name, url] of attempts) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
      const page = await context.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForTimeout(6000);
        const shot = path.join(outDir, `page-${name}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        const raw = await page.evaluate(extractTransfer);
        findings[name] = {
          title: await page.title(),
          transfer_read: await rail.readTransfer(
            {
              page,
              audit: async () => undefined,
            } as never,
            amount,
          ).catch((error: Error) => ({ error: error.message })),
          raw,
          body_text: (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').trim().slice(0, 400),
          screenshot: shot,
        };
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return findings;
}

async function main() {
  const outDir = path.join(process.cwd(), 'local', 'rails-verify');
  await mkdir(outDir, { recursive: true });
  const result: Record<string, unknown> = {
    ranAt: new Date().toISOString(),
    amountNaira: AMOUNT,
    rails: await railChecks(),
  };
  if (process.argv.includes('--page')) result.pages = await pageChecks(outDir);
  const file = path.join(outDir, 'result.json');
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n\nresult: ${file}\n`);
}

await main();
