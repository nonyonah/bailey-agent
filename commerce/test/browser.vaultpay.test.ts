/**
 * Paying a store's own checkout with the card a person stored in the vault.
 *
 * The fixture is a checkout shaped like a real one: the card fields are the
 * autofill tokens every store uses, and the pay button sends the card to the
 * store's processor with `fetch`. The agent types a placeholder and presses pay;
 * the vault pauses that one processor request, the person approves on their own
 * device, and the processor's answer is written back into the paused request so
 * the page finishes its own order.
 *
 * Nothing here ever sees a card: the placeholder is a test card no processor
 * charges, and the reply is the processor's own.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, Page } from 'playwright';
import { launchStealth } from '../src/browser/stealth.ts';
import { VaultPay, VAULT_PLACEHOLDER } from '../src/browser/vaultpay.ts';
import { CommerceError } from '../src/core/errors.ts';
import { parseMoney } from '../src/core/money.ts';
import type { Run } from '../src/browser/session.ts';
import type {
  CheckoutAuthorizationCreate,
  CheckoutRecognizer,
  VaultAuthorization,
  VaultCheckouts,
} from '../src/payments/vaultcheckout.ts';

const CHECKOUT = `<!doctype html><html><body>
<h1>Checkout</h1>
<form onsubmit="return false">
  <input autocomplete="cc-number" name="cardnumber" placeholder="Card number">
  <input autocomplete="cc-exp" name="expiry" placeholder="MM/YY">
  <input autocomplete="cc-csc" name="cvc" placeholder="CVC">
  <button type="button" id="pay" onclick="payNow()">Pay now ₦16,699.00</button>
</form>
<pre id="result">waiting</pre>
<script>
async function payNow() {
  document.getElementById('result').textContent = 'paying';
  try {
    const answered = await fetch('/processor/charge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        card: document.querySelector('[name=cardnumber]').value,
        amount: 1669900,
        currency: 'ngn',
      }),
    });
    const data = await answered.json();
    document.getElementById('result').textContent = data.ok ? 'Paid, reference ' + data.ref : 'Refused';
  } catch (error) {
    document.getElementById('result').textContent = 'Payment failed';
  }
}
</script>
</body></html>`;

const RECOGNIZER: CheckoutRecognizer = {
  psp: 'stripe',
  pattern: /\/processor\/charge/,
  hosts: [/^127\.0\.0\.1$/],
};

const TOTAL = parseMoney('16699.00', 'NGN');

/** A vault that answers the way Agentcard's did when a person approves with their passkey. */
class FakeCheckouts implements VaultCheckouts {
  readonly creates: CheckoutAuthorizationCreate[] = [];
  reads = 0;
  readonly #answer: 'approve' | 'decline' | 'expire';
  readonly #recognizers: CheckoutRecognizer[];

  constructor(answer: 'approve' | 'decline' | 'expire', recognizers: CheckoutRecognizer[] = [RECOGNIZER]) {
    this.#answer = answer;
    this.#recognizers = recognizers;
  }

  async recognizers(): Promise<CheckoutRecognizer[]> {
    return this.#recognizers;
  }

  async create(input: CheckoutAuthorizationCreate): Promise<VaultAuthorization> {
    this.creates.push(input);
    return {
      id: 'coa_test_1',
      status: 'awaiting_approval',
      approvalUrl: 'https://vault.agentcard.sh/approve/coa_test_1',
      approvalExpiresAt: '2026-12-15T12:40:00.000Z',
      psp: input.psp,
      mode: 'approve',
      executionMode: null,
      amount: input.amount ?? null,
      currency: input.currency ?? null,
      amountDisplay: '₦16,699.00',
      chargedAmount: null,
      chargedKind: null,
      response: null,
      reason: null,
    };
  }

  async read(): Promise<VaultAuthorization> {
    this.reads += 1;
    const settled = this.reads >= 2;
    const base: VaultAuthorization = {
      id: 'coa_test_1',
      status: settled ? (this.#answer === 'approve' ? 'approved' : this.#answer === 'decline' ? 'declined' : 'expired') : 'awaiting_approval',
      approvalUrl: 'https://vault.agentcard.sh/approve/coa_test_1',
      approvalExpiresAt: '2026-12-15T12:40:00.000Z',
      psp: 'stripe',
      mode: 'approve',
      executionMode: null,
      amount: 1_669_900,
      currency: 'ngn',
      amountDisplay: '₦16,699.00',
      chargedAmount: settled && this.#answer === 'approve' ? 1_669_900 : null,
      chargedKind: settled && this.#answer === 'approve' ? 'exact' : null,
      response: null,
      reason: this.#answer === 'decline' ? 'the person declined the payment' : null,
    };
    if (base.status !== 'approved') return base;
    return {
      ...base,
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, ref: 'ch_1' }),
      },
    };
  }
}

let browser: Browser;
let store: { origin: string; close(): Promise<void> };
let chargedRequests = 0;

async function checkoutPage(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/checkouts/1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CHECKOUT);
      return;
    }
    if (url === '/processor/charge') {
      chargedRequests += 1;
      response.writeHead(402, { 'content-type': 'application/json' }).end('{"ok":false}');
      return;
    }
    response.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A page that also records what the agent said it did, and nothing that it typed. */
function runOf(target: Page, audits: { action: string; fields: Record<string, unknown> }[]): Run {
  return {
    page: target,
    open: async (url: string) => {
      await target.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    },
    audit: async (action: string, fields: Record<string, unknown>) => {
      audits.push({ action, fields });
      return undefined;
    },
  } as unknown as Run;
}

/** The payment, on a fresh page: watch for the processor, then type and press pay. */
async function paying(checkouts: VaultCheckouts) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  const audits: { action: string; fields: Record<string, unknown> }[] = [];
  const run = runOf(page, audits);
  await run.open(`${store.origin}/checkouts/1`);
  const pay = new VaultPay({
    run,
    checkouts,
    user: 'usr_abc',
    merchant: 'Supermart NG',
    total: TOTAL,
    title: 'Indomie Instant Noodles Chicken 70 g x40',
    pollMs: 1,
    wait: async () => undefined,
  });
  const watched = await pay.watch();
  const injection = await pay.pay();
  return { context, page, audits, pay, watched, injection };
}

before(async () => {
  browser = await launchStealth({ headless: true });
  store = await checkoutPage();
});

after(async () => {
  await store.close();
  await browser.close();
});

describe('the vault card paying a store checkout', () => {
  it('pauses the processor request and finishes the page with the processor\'s own answer', async () => {
    const vault = new FakeCheckouts('approve');
    const { context, page, audits, pay, watched, injection } = await paying(vault);
    try {
      assert.deepEqual(watched.map((entry) => entry.psp), ['stripe']);
      assert.deepEqual(injection.filled.length > 0, true, 'the card fields were filled');

      const captured = await pay.captured();
      assert.equal(captured.authorizationId, 'coa_test_1');
      assert.equal(captured.approvalUrl, 'https://vault.agentcard.sh/approve/coa_test_1');
      assert.equal(captured.amountDisplay, '₦16,699.00');

      const decided = await pay.decision();
      assert.equal(decided.outcome, 'paid');
      assert.equal(decided.replayed, true);
      assert.equal(decided.chargedAmount, 1_669_900);
      assert.equal(decided.chargedKind, 'exact');

      // The page carried on as if it had always had a card.
      const result = await page.locator('#result').textContent();
      assert.equal(result, 'Paid, reference ch_1');

      // The authorization is for this store, this amount, and this exact request.
      assert.equal(vault.creates.length, 1);
      const created = vault.creates[0] as CheckoutAuthorizationCreate;
      assert.equal(created.user, 'usr_abc');
      assert.equal(created.merchant, 'Supermart NG');
      assert.equal(created.checkoutOrigin, store.origin);
      assert.equal(created.amount, 1_669_900);
      assert.equal(created.currency, 'ngn');
      assert.equal(created.psp, 'stripe');
      assert.match(created.request.url, /\/processor\/charge$/);
      assert.equal(created.request.method, 'POST');
      assert.equal(created.request.headers['content-type'], 'application/json');
      // What was typed is the placeholder, never a card.
      assert.match(String(created.request.body), new RegExp(VAULT_PLACEHOLDER.number));
      assert.equal('host' in created.request.headers, false, 'the request is not tied to our own connection');
      assert.equal('content-length' in created.request.headers, false);
      assert.deepEqual(created.lineItems, [
        { title: 'Indomie Instant Noodles Chicken 70 g x40', quantity: 1, unitAmount: 1_669_900 },
      ]);

      const actions = audits.map((entry) => entry.action);
      // The click and the replayed answer race inside the page; the log is a set.
      assert.deepEqual(actions.sort(), ['card_injected', 'vault_paused', 'vault_pay_pressed', 'vault_replayed', 'vault_watch']);
      const of = (action: string) => audits.find((entry) => entry.action === action)?.fields;
      assert.equal(of('vault_paused')?.authorization, 'coa_test_1');
      assert.equal(of('vault_replayed')?.status, 200);
      // Nothing of the reply is in the log.
      assert.equal(JSON.stringify(audits).includes('ch_1'), false);
    } finally {
      await context.close();
    }
  });

  it('leaves the page unpaid when the person declines, and says so', async () => {
    const vault = new FakeCheckouts('decline');
    const { context, page, pay } = await paying(vault);
    try {
      const captured = await pay.captured();
      assert.equal(captured.authorizationId, 'coa_test_1', 'the approval was still asked for');
      const decided = await pay.decision();
      assert.equal(decided.outcome, 'declined');
      assert.equal(decided.replayed, false);
      assert.match(String(decided.reason), /declined/);
      // The paused request was dropped, so the store never heard a card was charged.
      const result = await page.locator('#result').textContent();
      assert.equal(result, 'Payment failed');
      assert.equal(chargedRequests, 0, 'the store\'s own server was never asked to charge');
    } finally {
      await context.close();
    }
  });

  it('gives up rather than waiting forever when nobody answers', async () => {
    const vault = new FakeCheckouts('expire');
    const { context, pay } = await paying(vault);
    try {
      await pay.captured();
      const decided = await pay.decision();
      assert.equal(decided.outcome, 'expired');
      assert.equal(decided.replayed, false);
      assert.match(String(decided.reason), /approved within the time/);
    } finally {
      await context.close();
    }
  });

  it('refuses a checkout whose processor it cannot pause', async () => {
    const vault = new FakeCheckouts('approve', []);
    const context = await browser.newContext();
    const page = await context.newPage();
    const audits: { action: string; fields: Record<string, unknown> }[] = [];
    const pay = new VaultPay({
      run: runOf(page, audits),
      checkouts: vault,
      user: 'usr_abc',
      merchant: 'Supermart NG',
      total: TOTAL,
      title: 'Indomie Instant Noodles Chicken 70 g x40',
    });
    try {
      await assert.rejects(() => pay.watch(), (error: unknown) => {
        assert.ok(error instanceof CommerceError);
        assert.equal(error.code, 'merchant_unsupported');
        return true;
      });
      assert.equal(vault.creates.length, 0);
    } finally {
      await context.close();
    }
  });

  it('lets a request through untouched when it is not a processor it knows', async () => {
    // A rule for another host: the checkout's own charge is none of its business.
    const elsewhere: CheckoutRecognizer = { psp: 'stripe', pattern: /^api\.stripe\.com\//, hosts: [/^api\.stripe\.com$/] };
    const vault = new FakeCheckouts('approve', [elsewhere]);
    const before = chargedRequests;
    const { context, page } = await paying(vault);
    try {
      await page.waitForFunction(() => document.getElementById('result')?.textContent !== 'paying', undefined, { timeout: 10_000 });
      assert.equal(chargedRequests, before + 1, 'the page\'s own request reached the store');
      assert.equal(await page.locator('#result').textContent(), 'Refused');
      assert.equal(vault.creates.length, 0, 'nothing was paused, so nothing was asked of the person');
    } finally {
      await context.close();
    }
  });
});
