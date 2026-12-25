/**
 * Paying a cinema order on the cinema's own payment page.
 *
 * No approval page of ours is opened: the card is filled into the cinema's
 * payment page by the vault, and a transfer hands the person the bank account
 * that page states. This holds the API and the adapter to that.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteTerms } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import type { CardVault, PlaceholderCard } from '../src/payments/vault.ts';
import type { BrowserProvider, Run } from '../src/browser/session.ts';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
import type { VivaShowtime } from '../src/merchants/cinema/viva.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const userSalt = 'c'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000000';

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('200000.00'),
  weekly: naira('500000.00'),
  monthly: naira('2000000.00'),
};

const CARD: PlaceholderCard = {
  number: '4242424242424242',
  expMonth: '12',
  expYear: '2030',
  cvc: '123',
  injectionRef: 'card_1',
};

const vault: CardVault = {
  id: 'agentcard',
  enabled: true,
  merchantCheck: async () => 'supported',
  prepare: async () => ({ transactionId: 'card_1', nextAction: 'payment_ready' }),
  placeholder: async () => CARD,
  status: async () => 'paid',
};

const SHOWTIME: VivaShowtime = {
  id: '3dcf836f-b48d-43dc-a273-c38cc3915472',
  cinemaId: 'viv-a3972994',
  cinema: 'Viva Enugu',
  film: 'The Angry Birds Movie 3',
  startTime: '2026-12-26T11:05:00Z',
  tickets: [{
    id: '269043fd-ec9f-4646-9738-5696c6305471',
    ticketId: 'aa6145b4-35e8-4cba-8c37-324ea5c450dc',
    ticketName: 'Ticket, Popcorn & Ice cream(BB)',
    shortName: 'T, Popcorn & Ice (BB)',
    price: 10000,
    ticketPackage: {
      items: [
        { itemId: '320df913-f2a4-4e93-9b58-31839ee897fb', name: ' Ice Cream ', price: 1500, quantity: 1 },
        { itemId: '5512c60a-56c5-44e8-9237-dc38d768f8a4', name: 'Large Popcorn', price: 3500, quantity: 1 },
      ],
      itemParents: [],
      tickets: [{ ticketId: 'b5f333cf-7c83-4b4d-a163-7722541797a1', ticketName: ' Ticket only', quantity: 1, price: 5000 }],
    },
  }],
};

const GUEST = { firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' };

function termsFor(paymentMethod: string): QuoteTerms {
  const now = Date.now();
  return {
    merchant: 'cinema',
    itemId: 'cinema:viva:enugu',
    title: 'Viva Enugu. The Angry Birds Movie 3. 2026-12-26 12:05. 2 Ticket, Popcorn & Ice cream(BB) at 10000.00; no food',
    quantity: 2,
    unitPrice: naira('10000.00'),
    subtotal: naira('20000.00'),
    fees: { delivery: { currency: 'NGN', units: 0 }, service: { currency: 'NGN', units: 0 }, other: [] },
    total: naira('20000.00'),
    totalIsFinal: false,
    paymentMethod,
    mode: 'handoff',
    delivery: { summary: 'Ada Okonkwo', targetHash: 'h'.repeat(43) },
    cinema: {
      branchId: 'cinema:viva:enugu',
      showtimeId: SHOWTIME.id,
      film: SHOWTIME.film,
      date: '2026-12-26',
      time: '12:05',
      tickets: [{ name: 'Ticket, Popcorn & Ice cream(BB)', quantity: 2 }],
      snacks: [],
      guest: GUEST,
    },
    createdAt: now,
    expiresAt: now + 90_000,
  };
}

describe('the cinema adapter pays on the cinema payment page', () => {
  it('creates the booking, opens the Nomba checkout, fills the vault card and pays', async () => {
    const opened: string[] = [];
    const filled: Array<[string, string]> = [];
    const clicked: string[] = [];
    const audits: string[] = [];
    const fakeRun = {
      page: {
        url: () => 'https://checkout.nomba.com/pay/abc12345',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: (role: string, options?: { name?: RegExp }) => ({
          first: () => ({
            count: async () => 1,
            click: async () => {
              clicked.push(`${role}:${String(options?.name ?? '')}`);
            },
          }),
        }),
        getByText: () => ({ first: () => ({ click: async () => undefined }) }),
        locator: (selector: string) => ({
          first: () => ({
            count: async () => (/cc-name|cardholder/i.test(selector) ? 0 : 1),
            isVisible: async () => !/cc-name|cardholder/i.test(selector),
            waitFor: async () => undefined,
            evaluate: async () => 'input',
            fill: async (value: string) => {
              filled.push([selector, value]);
            },
          }),
        }),
        frames: () => [],
      },
      open: async (url: string) => {
        opened.push(url);
      },
      audit: async (action: string) => {
        audits.push(action);
      },
    } as unknown as Run;
    const provider: BrowserProvider = {
      run: async (context, work) => {
        assert.ok(context.allowlist.includes('nomba.com'));
        return work(fakeRun);
      },
    };
    let booked = 0;
    const cinema = new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' };
      },
    });
    const order = {
      id: `ord_${'a'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Viva Enugu. The Angry Birds Movie 3.',
      quantity: 2,
      total: naira('20000.00'),
      maxSpend: naira('20000.00'),
      approval: { challengeId: 'vault_ord', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const result = await cinema.payByCard(order, { userId: 'u', city: 'Enugu', device: 'desktop' }, vault, undefined, termsFor('card'));
    assert.equal(booked, 1);
    assert.deepEqual(opened, ['https://checkout.nomba.com/pay/abc12345']);
    assert.equal(result.kind, 'paid');
    assert.equal(result.merchantOrderRef, 'bk_1');
    assert.equal(result.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    assert.deepEqual(filled.map(([selector]) => selector), [
      'input[autocomplete="cc-number"]',
      'input[autocomplete="cc-exp"]',
      'input[autocomplete="cc-csc"]',
    ]);
    assert.equal(filled[0]?.[1], CARD.number);
    assert.equal(filled[1]?.[1], '12/30');
    assert.equal(filled[2]?.[1], CARD.cvc);
    assert.ok(clicked.some((entry) => entry.startsWith('button:/^card$/i')));
    assert.ok(clicked.some((entry) => entry.startsWith('button:/^pay\\b/i')));
    assert.ok(audits.includes('card_injected'));
  });
});

describe('the cinema API opens no approval page', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let developerId: string;
  let server: ReturnType<typeof createApiServer>;
  const seen: Array<{ orderId: string; terms: QuoteTerms | undefined }> = [];

  const cinemaAdapter = (): MerchantAdapter => ({
    id: 'cinema',
    modes: ['handoff'],
    rails: ['paystack', 'card_vault', 'bank_transfer'],
    allowlist: ['web.vivacinemas.com'],
    selfPays: true,
    search: async () => ({ items: [], cached: false }),
    item: async () => ({}) as never,
    quote: async () => ({}) as never,
    startOrder: async () => ({ merchantOrderId: 'bk_1', url: 'https://checkout.nomba.com/pay/abc12345' }),
    getStatus: async () => null,
    payByCard: async (order, _context, _vault, _item, terms) => {
      seen.push({ orderId: order.id, terms });
      return {
        kind: 'paid',
        transactionId: 'card_1',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        merchantOrderRef: 'bk_1',
        statusUrl: 'https://checkout.nomba.com/pay/abc12345',
      };
    },
    placeTransfer: async (order, _context, terms) => {
      seen.push({ orderId: order.id, terms });
      return {
        instruction: {
          kind: 'transfer',
          method: 'Bank transfer',
          bank: 'Nombank MFB',
          accountName: 'VIVA CINEMAS LTD',
          accountNumber: '7311061265',
          amount: naira('20000.00'),
          reference: 'ref-1',
        },
        placed: { orderNumber: 'bk_1', confirmed: false, statusUrl: 'https://checkout.nomba.com/pay/abc12345' },
      };
    },
  });

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-'));
    db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register(cinemaAdapter());
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function call(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
    const response = await fetch(`${base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  async function orderFor(paymentMethod: string, key: string): Promise<string> {
    const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
    await db.rememberQuote(developerId, quoteId, termsFor(paymentMethod));
    const created = await call('/v1/orders', {
      quote_id: quoteId,
      idempotency_key: key,
      max_spend: { amount: '20000.00', currency: 'NGN' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.approval_url, undefined, 'a cinema opens no approval page of ours');
    assert.equal(created.body.payment_method, paymentMethod);
    return String(created.body.order_id);
  }

  it('asks for pay-card on a card order and places it once the vault card pays', async () => {
    const orderId = await orderFor('card', 'cinema-card-1');
    const created = await call(`/v1/orders/${orderId}`);
    assert.equal(created.status, 200);
    const started = await call(`/v1/orders/${orderId}/pay-card`, {});
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.status, 'paying');
    let read = started;
    for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      read = await call(`/v1/orders/${orderId}/pay-card`);
    }
    assert.equal(read.body.status, 'paid');
    assert.equal(read.body.merchant_order_ref, 'bk_1');
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'placed');
    assert.equal(order.merchantOrderRef, 'bk_1');
    assert.equal(order.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    const call_ = seen.find((entry) => entry.orderId === orderId);
    assert.equal(call_?.terms?.cinema?.showtimeId, SHOWTIME.id);
    assert.equal(call_?.terms?.cinema?.tickets[0]?.name, 'Ticket, Popcorn & Ice cream(BB)');
  });

  it('returns the bank account details for an account order, with no approval page', async () => {
    const orderId = await orderFor('account', 'cinema-account-1');
    const placed = await call(`/v1/orders/${orderId}/place-transfer`, {});
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.status, 'awaiting_payment');
    assert.equal(placed.body.merchant_order_ref, 'bk_1');
    assert.equal(placed.body.instruction.kind, 'transfer');
    assert.equal(placed.body.instruction.bank, 'Nombank MFB');
    assert.equal(placed.body.instruction.accountName, 'VIVA CINEMAS LTD');
    assert.equal(placed.body.instruction.accountNumber, '7311061265');
    assert.equal(placed.body.instruction.amount.units, 2_000_000);
    assert.equal(placed.body.instruction.amount.currency, 'NGN');
    assert.equal(placed.body.instruction.reference, 'ref-1');
    assert.match(String(placed.body.next_step), /Never send the payment page link/);
    const order = await db.order(developerId, orderId);
    assert.equal(order.status, 'awaiting_user', 'nothing is paid until the person transfers');
    assert.equal(order.merchantOrderRef, 'bk_1');
    assert.equal(order.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
  });

  it('refuses pay-vault and place for a cinema order, pointing at the cinema payment page', async () => {
    const orderId = await orderFor('card', 'cinema-refuse-1');
    const vaultPay = await call(`/v1/orders/${orderId}/pay-vault`, {});
    assert.equal(vaultPay.status, 422);
    assert.equal(vaultPay.body.error, 'merchant_unsupported');
    assert.match(String(vaultPay.body.message), /pay-card|place-transfer/);
    const place = await call(`/v1/orders/${orderId}/place`, {});
    assert.equal(place.status, 422);
    assert.equal(place.body.error, 'merchant_unsupported');
    assert.match(String(place.body.message), /pay-card|place-transfer/);
  });
});
