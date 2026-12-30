import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { injectCard, CARD_SELECTORS } from '../src/browser/card.ts';
import { payByCard } from '../src/payments/cardcheckout.ts';
import type { CardVault, PlaceholderCard } from '../src/payments/vault.ts';
import { assertNoCardData } from '../src/core/carddata.ts';
import { parseMoney } from '../src/core/money.ts';
import type { StoredOrder } from '../src/core/store.ts';
import { Store } from '../src/core/store.ts';
import { AdapterRegistry } from '../src/core/merchant.ts';
import { createApiServer } from '../src/api/server.ts';
import type { Run } from '../src/browser/session.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const caps = {
  perOrder: naira('50000.00'),
  daily: naira('200000.00'),
  weekly: naira('1000000.00'),
  monthly: naira('2000000.00'),
};
const userSalt = 'v'.repeat(32);
const approvalSecret = 'v'.repeat(40);

const CARD: PlaceholderCard = {
  number: '4242424242424242',
  expMonth: '12',
  expYear: '2030',
  cvc: '123',
  injectionRef: 'inj_test',
};

class FakeVault implements CardVault {
  readonly id = 'sapiom' as const;
  enabled = true;
  compatibility: 'supported' | 'unsupported' = 'supported';
  nextAction = 'payment_ready';
  approvalUrl: string | undefined = 'https://vault.test/approve/1';
  outcome: 'paid' | 'pending' | 'failed' | 'unknown' = 'paid';
  statusThrows = false;
  placeholderThrows = false;
  prepared = 0;
  placeholders = 0;

  async merchantCheck(): Promise<'supported' | 'unsupported'> {
    return this.compatibility;
  }

  async prepare(): Promise<{ transactionId: string; nextAction: string; approvalUrl?: string }> {
    this.prepared += 1;
    return {
      transactionId: 'vtx_1',
      nextAction: this.nextAction,
      ...(this.approvalUrl ? { approvalUrl: this.approvalUrl } : {}),
    };
  }

  async placeholder(): Promise<PlaceholderCard> {
    this.placeholders += 1;
    if (this.placeholderThrows) throw new Error('card mint failed');
    return CARD;
  }

  async status(): Promise<'paid' | 'pending' | 'failed' | 'unknown'> {
    if (this.statusThrows) throw new Error('vault unreachable');
    return this.outcome;
  }
}

const CARD_FORM = `<!doctype html><form onsubmit="return false">
  <input autocomplete="cc-number" name="cardnumber">
  <input autocomplete="cc-exp">
  <input autocomplete="cc-csc">
  <button type="submit">Pay</button>
</form>`;

const NO_CARD_FORM = `<!doctype html><form onsubmit="return false">
  <input name="email"><button type="submit">Pay</button>
</form>`;

const CARD_FORM_WITH_REQUIRED_NAME = `<!doctype html><form onsubmit="return false">
  <input autocomplete="cc-number" name="cardnumber">
  <input autocomplete="cc-exp">
  <input autocomplete="cc-csc">
  <input autocomplete="cc-name" required>
  <button type="submit">Pay</button>
</form>`;

const CARD_FORM_WITH_OPTIONAL_NAME = CARD_FORM_WITH_REQUIRED_NAME.replace(' required', '');

function order(overrides: Partial<StoredOrder> = {}): StoredOrder {
  return {
    id: `ord_${'a'.repeat(24)}`,
    developerId: `dev_${'a'.repeat(24)}`,
    merchant: 'shop',
    quoteId: `qte_${'a'.repeat(24)}`,
    termsHash: 'h'.repeat(43),
    status: 'awaiting_user',
    approval: { challengeId: 'apt_' + 'a'.repeat(24), verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    title: 'Generic Notebook A5',
    quantity: 1,
    total: naira('5000.00'),
    maxSpend: naira('5000.00'),
    receipt: null,
    payment: null,
    city: 'Lagos',
    device: 'desktop',
    userRefHash: 'u'.repeat(43),
    ...overrides,
  } as unknown as StoredOrder;
}

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
});

async function pageWith(html: string): Promise<{ run: Run; audits: Array<{ action: string; fields: unknown }>; page: any; context: any }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent(html);
  const audits: Array<{ action: string; fields: unknown }> = [];
  return {
    run: { page, audit: async (action: string, fields: unknown) => void audits.push({ action, fields }) } as unknown as Run,
    audits,
    page,
    context,
  };
}

describe('typing a placeholder into a checkout', async () => {
  it('fills the card fields and names them in the audit, never their values', async () => {
    const { run, audits, page, context } = await pageWith(CARD_FORM);
    try {
      const report = await injectCard(run, CARD);
      assert.deepEqual(report.filled, ['number', 'expiry', 'cvc']);
      assert.equal(report.expiryCombined, true);
      assert.equal(await page.inputValue(CARD_SELECTORS.number[0] as string), CARD.number);
      // One expiry field takes MM/YY: a four-digit year is read as a malformed date.
      assert.equal(await page.inputValue(CARD_SELECTORS.expiry[0] as string), '12/30');
      assert.equal(await page.inputValue(CARD_SELECTORS.cvc[0] as string), CARD.cvc);

      const injected = audits.find((entry) => entry.action === 'card_injected');
      assert.ok(injected);
      const logged = JSON.stringify(audits);
      for (const value of [CARD.number, CARD.cvc, '12/30']) {
        assert.equal(logged.includes(value), false, `${value} must not be in the audit log`);
      }
    } finally {
      await context.close();
    }
  });

  it('refuses a required name it does not have, before typing anything', async () => {
    const { run, audits, page, context } = await pageWith(CARD_FORM_WITH_REQUIRED_NAME);
    try {
      await assert.rejects(
        () => injectCard(run, CARD),
        (error: Error & { code?: string }) => error.code === 'merchant_unsupported' && /cardholder name/.test(error.message),
      );
      const refused = audits.find((entry) => entry.action === 'card_injection_refused');
      assert.match(JSON.stringify(refused), /name/);
      assert.equal(await page.inputValue(CARD_SELECTORS.number[0] as string), '', 'nothing is typed into a form we refuse');
    } finally {
      await context.close();
    }
  });

  it('fills the name when the vault states one', async () => {
    const { run, audits, page, context } = await pageWith(CARD_FORM_WITH_REQUIRED_NAME);
    try {
      const report = await injectCard(run, { ...CARD, name: 'NONSO ONAH' });
      assert.deepEqual(report.filled, ['number', 'expiry', 'cvc', 'name']);
      assert.equal(await page.inputValue('input[autocomplete="cc-name"]'), 'NONSO ONAH');
      const injected = audits.find((entry) => entry.action === 'card_injected');
      assert.match(JSON.stringify(injected), /"name_field":"filled"/);
      assert.equal(JSON.stringify(audits).includes('NONSO ONAH'), false, 'the name is not logged');
    } finally {
      await context.close();
    }
  });

  it('leaves an optional name field alone and says so', async () => {
    const { run, audits, context } = await pageWith(CARD_FORM_WITH_OPTIONAL_NAME);
    try {
      const report = await injectCard(run, CARD);
      assert.deepEqual(report.filled, ['number', 'expiry', 'cvc']);
      const injected = audits.find((entry) => entry.action === 'card_injected');
      assert.match(JSON.stringify(injected), /unfilled_optional/);
    } finally {
      await context.close();
    }
  });

  it('refuses a page with no card fields rather than half-filling one', async () => {
    const { run, audits, context } = await pageWith(NO_CARD_FORM);
    try {
      await assert.rejects(
        () => injectCard(run, CARD),
        (error: Error & { code?: string }) => error.code === 'merchant_unsupported',
      );
      const refused = audits.find((entry) => entry.action === 'card_injection_refused');
      assert.ok(refused);
      assert.match(JSON.stringify(refused), /number/);
    } finally {
      await context.close();
    }
  });
});

describe('paying by card through the vault', async () => {
  it('refuses when the vault is off, before it asks anything', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    vault.enabled = false;
    try {
      await assert.rejects(
        () => payByCard({ run, vault, order: order(), domain: 'shop.example' }),
        (error: Error & { code?: string }) => error.code === 'rail_unavailable',
      );
      assert.equal(vault.prepared, 0);
    } finally {
      await context.close();
    }
  });

  it('refuses an unapproved order, and a merchant the vault cannot pay', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    try {
      await assert.rejects(
        () => payByCard({ run, vault, order: order({ approval: null }), domain: 'shop.example' }),
        (error: Error & { code?: string }) => error.code === 'approval_required',
      );

      vault.compatibility = 'unsupported';
      await assert.rejects(
        () => payByCard({ run, vault, order: order(), domain: 'shop.example' }),
        (error: Error & { code?: string }) => error.code === 'merchant_unsupported',
      );
      assert.equal(vault.placeholders, 0);
    } finally {
      await context.close();
    }
  });

  it('hands a challenge to the person instead of typing past it', async () => {
    const { run, audits, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    vault.nextAction = 'approval';
    try {
      const result = await payByCard({ run, vault, order: order(), domain: 'shop.example' });
      assert.equal(result.kind, 'pending');
      assert.equal(result.kind === 'pending' ? result.approvalUrl : null, 'https://vault.test/approve/1');
      // Nothing was typed at a step that belongs to the person.
      assert.equal(vault.placeholders, 0);
      assert.ok(audits.some((entry) => entry.action === 'card_handoff'));
    } finally {
      await context.close();
    }
  });

  it('injects, submits and reports the processor’s verdict', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    let submitted = 0;
    try {
      const result = await payByCard({
        run,
        vault,
        order: order(),
        domain: 'shop.example',
        submit: async () => {
          submitted += 1;
        },
      });
      assert.equal(result.kind, 'paid');
      assert.equal(submitted, 1);
      assert.equal(vault.prepared, 1);
      assert.equal(vault.placeholders, 1);

      vault.outcome = 'failed';
      const again = await payByCard({ run, vault, order: order(), domain: 'shop.example', submit: async () => undefined });
      assert.equal(again.kind, 'failed');
    } finally {
      await context.close();
    }
  });

  it('records the transaction before the store pay button is clicked', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    const events: string[] = [];
    try {
      const result = await payByCard({
        run,
        vault,
        order: order(),
        domain: 'shop.example',
        onTransaction: (id) => {
          events.push(`tx:${id}`);
        },
        submit: async () => {
          events.push('submit');
        },
      });
      assert.equal(result.kind, 'paid');
      assert.deepEqual(events, ['tx:vtx_1', 'submit']);
    } finally {
      await context.close();
    }
  });

  it('reports a throw after the pay button as an unknown outcome, never nothing charged', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    vault.statusThrows = true;
    let submitted = 0;
    try {
      await assert.rejects(
        () => payByCard({
          run,
          vault,
          order: order(),
          domain: 'shop.example',
          submit: async () => {
            submitted += 1;
          },
        }),
        (error: Error & { code?: string; details?: Record<string, unknown> }) =>
          error.code === 'outcome_unknown'
          && error.details?.transaction_id === 'vtx_1'
          && error.details?.may_have_charged === true,
      );
      assert.equal(submitted, 1);
    } finally {
      await context.close();
    }
  });

  it('keeps a throw before the pay button as the error it was', async () => {
    const { run, context } = await pageWith(CARD_FORM);
    const vault = new FakeVault();
    vault.placeholderThrows = true;
    let submitted = 0;
    try {
      // No card ever reached the store, so a failed mint is not an unknown charge.
      await assert.rejects(
        () => payByCard({
          run,
          vault,
          order: order(),
          domain: 'shop.example',
          submit: async () => {
            submitted += 1;
          },
        }),
        (error: Error & { code?: string }) => error.message === 'card mint failed' && error.code !== 'outcome_unknown',
      );
      assert.equal(submitted, 0);
    } finally {
      await context.close();
    }
  });
});

describe('the API refuses card data', async () => {
  it('refuses card fields, a bare card number and a nested one', async () => {
    assert.throws(() => assertNoCardData({ card: { number: '4242424242424242' } }), /card data is never accepted/);
    assert.throws(() => assertNoCardData({ note: '4242 4242 4242 4242' }), /card data is never accepted/);
    assert.throws(() => assertNoCardData({ payment: { cvc: '123' } }), /card data is never accepted/);
    // A store's variant id is a long number that can pass Luhn by chance; it is an
    // id, and refusing it would make a real shop unbuyable.
    assert.doesNotThrow(() => assertNoCardData({ variant_id: '45490349506857' }));
    assert.doesNotThrow(() => assertNoCardData({ items: [{ id: '45490349506857', quantity: 1 }] }));
    assert.throws(() => assertNoCardData({ note: '45490349506857' }), /card data is never accepted/);
    // A reference, an account number and an amount are not card data.
    assertNoCardData({ reference: 'ord_0123456789', total: { amount: '5200.00', currency: 'NGN' } });
    assertNoCardData({ coordinates: { latitude: 6.5244, longitude: 3.3792 } });
  });

  it('refuses it over HTTP too, naming where it was', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-card-'));
    const store = new Store(path.join(directory, 'commerce.db'));
    const api = createApiServer({
      store,
      registry: new AdapterRegistry(),
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    try {
      const developer = await store.registerDeveloper({ name: 'Card Co', testMode: true });
      const response = await fetch(`${baseUrl}/v1/quote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': developer.apiKey },
        body: JSON.stringify({ item_id: 'jumia:x', card: { number: '4242424242424242' } }),
      });
      assert.equal(response.status, 400);
      const body = (await response.json()) as { error: string; at?: string };
      assert.equal(body.error, 'invalid_input');
      assert.equal(body.at, 'card.number');
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
