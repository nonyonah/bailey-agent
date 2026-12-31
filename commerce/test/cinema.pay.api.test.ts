/**
 * Paying a cinema order on the cinema's own payment page.
 *
 * No approval page of ours is opened: the card is filled into the cinema's
 * payment page by the vault, and a transfer hands the person the bank account
 * that page states. This holds the API and the adapter to that.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { CompactEncrypt } from 'jose';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/api/server.ts';
import { AdapterRegistry, type MerchantAdapter, type QuoteRequest, type QuoteTerms, type StartOrderRequest } from '../src/core/merchant.ts';
import { Store } from '../src/core/store.ts';
import { parseMoney } from '../src/core/money.ts';
import { CommerceError } from '../src/core/errors.ts';
import { DisabledVault, type CardVault, type PlaceholderCard } from '../src/payments/vault.ts';
import { crossmintEncryptionPublicKey, CrossmintVault } from '../src/payments/crossmint.ts';
import type { BrowserProvider, Run } from '../src/browser/session.ts';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
import type { VivaShowtime } from '../src/merchants/cinema/viva.ts';

const naira = (value: string) => parseMoney(value, 'NGN');
const userSalt = 'c'.repeat(32);
const approvalSecret = 'a'.repeat(40);
const USER_REF = 'photon:+2348000000000';

const caps = {
  perOrder: naira('50000.00'),
  daily: naira('300000.00'),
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

let vaultPrepares = 0;
const vault: CardVault = {
  id: 'agentcard',
  enabled: true,
  merchantCheck: async () => 'supported',
  prepare: async () => {
    vaultPrepares += 1;
    return { transactionId: 'card_1', nextAction: 'payment_ready' };
  },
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

function termsFor(paymentMethod: string, branchId = 'cinema:viva:enugu'): QuoteTerms {
  const now = Date.now();
  const branch = branchId.includes(':genesis:') ? 'Genesis Lekki Purple' : 'Viva Enugu';
  return {
    merchant: 'cinema',
    itemId: branchId,
    title: `${branch}. The Angry Birds Movie 3. 2026-12-26 12:05. 2 Ticket, Popcorn & Ice cream(BB) at 10000.00; no food`,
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
      branchId,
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
      termsHash: 'h'.repeat(43),
      approval: { challengeId: 'vault_ord', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const result = await cinema.payByCard(order, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card'));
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
  it('reuses the booking the order already carries instead of opening a second one', async () => {
    const opened: string[] = [];
    const fakeRun = {
      page: {
        url: () => 'https://checkout.nomba.com/pay/abc12345',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: () => ({ first: () => ({ count: async () => 1, click: async () => undefined }) }),
        getByText: () => ({ first: () => ({ click: async () => undefined }) }),
        locator: (selector: string) => ({
          first: () => ({
            count: async () => (/cc-name|cardholder/i.test(selector) ? 0 : 1),
            isVisible: async () => !/cc-name|cardholder/i.test(selector),
            waitFor: async () => undefined,
            evaluate: async () => 'input',
            fill: async () => undefined,
          }),
        }),
        frames: () => [],
      },
      open: async (url: string) => {
        opened.push(url);
      },
      audit: async () => undefined,
    } as unknown as Run;
    const provider: BrowserProvider = { run: async (_context, work) => work(fakeRun) };
    let booked = 0;
    const cinema = new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: 'bk_2', paymentUrl: 'https://checkout.nomba.com/pay/second123' };
      },
    });
    const order = {
      id: `ord_${'b'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Viva Enugu. The Angry Birds Movie 3.',
      quantity: 2,
      total: naira('20000.00'),
      maxSpend: naira('20000.00'),
      termsHash: 'h'.repeat(43),
      approval: { challengeId: 'vault_ord', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
      merchantOrderRef: 'bk_1',
      statusUrl: 'https://checkout.nomba.com/pay/abc12345',
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const result = await cinema.payByCard(order, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card'));
    assert.equal(booked, 0, 'no second booking is opened');
    assert.deepEqual(opened, ['https://checkout.nomba.com/pay/abc12345']);
    assert.equal(result.merchantOrderRef, 'bk_1');
    assert.equal(result.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
  });

  it('never fills the card into a cinema payment page that was already handed to the person', async () => {
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const run = {
      page: {
        url: () => 'https://checkout.nomba.com/pay/abc12345',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: () => ({ first: () => ({ count: async () => 1, click: async () => undefined }) }),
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
      audit: async () => undefined,
    } as unknown as Run;
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    let booked = 0;
    const cinema = new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' };
      },
    });
    const baseOrder = {
      id: `ord_${'f'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Viva Enugu. The Angry Birds Movie 3.',
      quantity: 2,
      total: naira('20000.00'),
      maxSpend: naira('20000.00'),
      userRefHash: 'u'.repeat(43),
      termsHash: 'h'.repeat(43),
      approval: { challengeId: 'vault_ord', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
      merchantOrderRef: 'bk_1',
      statusUrl: 'https://checkout.nomba.com/pay/abc12345',
    };
    // A page handed over as pending (no card filled) is never card-filled on a
    // retry: the person may have paid it already.
    const handed = {
      ...baseOrder,
      cardPayment: { status: 'pending', approval_url: 'https://checkout.nomba.com/pay/abc12345' },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const afterHandoff = await cinema.payByCard(handed, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card'));
    assert.equal(booked, 0, 'the booking was reused');
    assert.equal(afterHandoff.kind, 'pending');
    assert.equal(afterHandoff.approvalUrl, 'https://checkout.nomba.com/pay/abc12345');
    assert.equal(afterHandoff.handedOff, true, 'the answer is marked as a handoff, not a card fill');
    assert.deepEqual(opened, [], 'the handed-over page was not opened again');
    assert.deepEqual(filled, [], 'no card was filled into a page the person may have paid');
    // A card already filled into the page (and possibly submitted) is not filled
    // twice, whatever the stored URL says: the filled fields are the signal.
    const submitted = {
      ...baseOrder,
      cardPayment: { status: 'pending', filled: ['number', 'expiry', 'cvc'], card_transaction: 'card_1' },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const again = await cinema.payByCard(submitted, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card'));
    assert.equal(again.kind, 'pending');
    assert.equal(again.approvalUrl, 'https://checkout.nomba.com/pay/abc12345');
    assert.equal(again.handedOff, true);
    assert.equal(booked, 0);
    assert.deepEqual(opened, []);
    assert.deepEqual(filled, []);
    // A state recorded as handed off is never filled again even when the stored
    // URL differs from the page (a redirect or a rewritten query string).
    const marked = {
      ...baseOrder,
      statusUrl: 'https://checkout.nomba.com/pay/abc12345',
      cardPayment: { status: 'pending', handed_off: true, payment_url: 'https://checkout.nomba.com/pay/redirected' },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const markedAgain = await cinema.payByCard(marked, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card'));
    assert.equal(markedAgain.kind, 'pending');
    assert.equal(markedAgain.handedOff, true);
    assert.deepEqual(opened, []);
    assert.deepEqual(filled, []);
    // A handoff already recorded with no booking reference on the order never
    // books a second time: the order has to be read first.
    const orphan = {
      ...baseOrder,
      merchantOrderRef: null,
      statusUrl: null,
      cardPayment: { status: 'pending', handed_off: true },
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    await assert.rejects(
      () => cinema.payByCard(orphan, { userId: 'u', city: 'Enugu', device: 'desktop' }, { ...vault, id: 'sapiom' }, undefined, termsFor('card')),
      (error: unknown) => error instanceof CommerceError && error.code === 'conflict',
    );
    assert.equal(booked, 0, 'no second booking was made');
  });

  it('hands a Viva card order to the Nomba page when the vault has no approval gate of its own', async () => {
    let booked = 0;
    const cinema = new CinemaAdapter({
      provider: { run: async () => { throw new Error('no browser run is needed for a handoff'); } },
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: 'bk_3', paymentUrl: 'https://checkout.nomba.com/pay/handoff123' };
      },
    });
    const order = {
      id: `ord_${'c'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Viva Enugu. The Angry Birds Movie 3.',
      quantity: 2,
      total: naira('20000.00'),
      maxSpend: naira('20000.00'),
      approval: null,
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const result = await cinema.payByCard(order, { userId: 'u', city: 'Enugu', device: 'desktop' }, vault, undefined, termsFor('card'));
    assert.equal(booked, 1);
    assert.equal(result.kind, 'pending');
    assert.equal(result.approvalUrl, 'https://checkout.nomba.com/pay/handoff123');
    assert.equal(result.merchantOrderRef, 'bk_3');
    assert.equal(result.statusUrl, 'https://checkout.nomba.com/pay/handoff123');
    assert.equal(result.amount?.units, 2_000_000);
  });

  it('drives Genesis to its review basket and hands the person that page to pay on', async () => {
    const BASKET = 'GC 3 TICKET ONLY\n\t1\t₦8000.00\tX\nBooking Fee\t₦200.00\nGrand Totals\n\t1\t₦8200.00\nTotal to pay by card\n\t\n₦8200.00\nBack\nConfirm';
    const SESSION = 'hjc03iafmk7llqkpa2jvs1lnaopeufcn';
    const BASKET_URL = `https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=${SESSION}&nodecorators=true&`;
    const genesisTerms = (): QuoteTerms => ({
      ...termsFor('account'),
      itemId: 'cinema:genesis:uyo',
      title: 'Genesis Ibom Tropicana. AVENGERS: DOOMSDAY. 2026-12-25 19:40.',
      cinema: {
        branchId: 'cinema:genesis:uyo',
        perfcode: '3340',
        bookUrl: 'https://genesiscinemas.com/ibom-tropicana-mall-uyo/booknow/3340/',
        film: 'AVENGERS: DOOMSDAY',
        date: '2026-12-25',
        time: '19:40',
        tickets: [{ name: 'GC 3 TICKET ONLY', quantity: 1 }],
        snacks: [],
        guest: GUEST,
      },
    });
    const makeRun = (phase: { step: 'actual_book' | 'sell_concessions' | 'enter_details' | 'show_basket'; basket?: string; concessions?: boolean }) => {
      const opened: string[] = [];
      const filled: Array<[string, string]> = [];
      const clicked: string[] = [];
      const page = {
        url: () => 'https://genesiscinemas.com/ibom-tropicana-mall-uyo/booknow/3340/',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
        getByText: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
        locator: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false, waitFor: async () => undefined, click: async () => undefined, fill: async () => undefined, evaluate: async () => 'input' }) }),
        frames: () => frames(),
      };
      const frame = (url: string, handlers: { click?: Record<string, () => void>; evaluate?: (fn: unknown, arg?: unknown) => unknown }) => ({
        url: () => url,
        page: () => page,
        waitForLoadState: async () => undefined,
        getByText: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
        getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
        locator: (selector: string) => {
          const locator = {
            count: async () => 1,
            isVisible: async () => true,
            waitFor: async () => undefined,
            fill: async (value: string) => {
              filled.push([selector, value]);
            },
            click: async () => {
              clicked.push(selector);
              handlers.click?.[selector]?.();
            },
            evaluate: async () => 'input',
            first: () => locator,
          };
          return locator;
        },
        evaluate: async (fn: unknown, arg?: unknown) => (handlers.evaluate ? handlers.evaluate(fn, arg) : ''),
      });
      const frames = () => {
        if (phase.step === 'actual_book') {
          return [frame('https://eu.internet-ticketing.com/sales/genuyo/actual_book?perfcode=3340&nodecorators=1', {
            click: { '#post-book-form-button2': () => { phase.step = phase.concessions === true ? 'sell_concessions' : 'enter_details'; } },
            evaluate: () => [],
          })];
        }
        if (phase.step === 'sell_concessions') {
          return [frame('https://eu.internet-ticketing.com/sales/genuyo/sell_concessions?perfcode=3340&nodecorators=true', {
            click: { '#sell-concessions-next-button': () => { phase.step = 'enter_details'; } },
            evaluate: () => '',
          })];
        }
        if (phase.step === 'enter_details') {
          return [frame('https://eu.internet-ticketing.com/sales/genuyo/enter_details?perfcode=3340', {
            click: { '#details-continue-button1': () => { phase.step = 'show_basket'; } },
            evaluate: () => undefined,
          })];
        }
        return [frame(BASKET_URL, { evaluate: () => (phase.basket ?? BASKET) })];
      };
      const run = {
        page,
        open: async (url: string) => {
          opened.push(url);
        },
        audit: async () => undefined,
      } as unknown as Run;
      return { run, opened, filled, clicked };
    };
    const providerFor = (run: Run): BrowserProvider => ({ run: async (_context, work) => work(run) });
    const order = {
      id: `ord_${'c'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Genesis Ibom Tropicana. AVENGERS: DOOMSDAY.',
      quantity: 1,
      total: naira('8000.00'),
      maxSpend: naira('8500.00'),
      approval: null,
    } as unknown as Parameters<CinemaAdapter['placeTransfer']>[0];

    const paid = makeRun({ step: 'actual_book' });
    const cinema = new CinemaAdapter({ provider: providerFor(paid.run) });
    const placed = await cinema.placeTransfer(order, { userId: 'u', city: 'Uyo', device: 'desktop' }, genesisTerms());
    assert.deepEqual(paid.opened, ['https://genesiscinemas.com/ibom-tropicana-mall-uyo/booknow/3340/']);
    assert.equal(placed.handoff?.url, BASKET_URL);
    assert.equal(placed.handoff?.amount.units, 820_000);
    assert.equal(placed.placed.orderNumber, SESSION);
    assert.equal(placed.placed.statusUrl, BASKET_URL);
    assert.equal(placed.instruction, undefined);
    assert.deepEqual(paid.filled.map(([selector]) => selector), ['#contact-name', '#contact-phone', '#contact-email', '#contact-email-check']);

    // The card path hands the same review basket back as the link to send.
    const cardRun = makeRun({ step: 'actual_book' });
    const cardCinema = new CinemaAdapter({ provider: providerFor(cardRun.run) });
    const cardOrder = { ...order, approval: { challengeId: 'passkey_1', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) } };
    const card = await cardCinema.payByCard(cardOrder, { userId: 'u', city: 'Uyo', device: 'desktop' }, vault, undefined, genesisTerms());
    assert.equal(card.kind, 'pending');
    assert.equal(card.kind === 'pending' ? card.approvalUrl : null, BASKET_URL);
    assert.equal(card.merchantOrderRef, SESSION);
    assert.equal(card.statusUrl, BASKET_URL);
    assert.equal(card.amount?.units, 820_000);

    // A combo ticket (Festival's BLOCKBUSTERS COMBO) passes through a products
    // step before the guest details: it is skipped, not sold a second time.
    const comboRun = makeRun({ step: 'actual_book', concessions: true });
    const combo = await new CinemaAdapter({ provider: providerFor(comboRun.run) })
      .placeTransfer(order, { userId: 'u', city: 'Uyo', device: 'desktop' }, genesisTerms());
    assert.equal(combo.handoff?.url, BASKET_URL);
    assert.equal(combo.handoff?.amount.units, 820_000);
    assert.ok(comboRun.clicked.includes('#sell-concessions-next-button'), 'the products step was skipped');
    assert.deepEqual(comboRun.filled.map(([selector]) => selector), ['#contact-name', '#contact-phone', '#contact-email', '#contact-email-check']);

    // A basket above the approved ceiling is refused before anything is handed out.
    const over = makeRun({ step: 'actual_book', basket: BASKET.replace(/8200/g, '9000') });
    const capped = new CinemaAdapter({ provider: providerFor(over.run) });
    await assert.rejects(
      capped.placeTransfer(order, { userId: 'u', city: 'Uyo', device: 'desktop' }, genesisTerms()),
      (error: CommerceError) => {
        assert.equal(error.code, 'spend_cap');
        return true;
      },
    );
  });

  it('hands a Genesis card order to Genesis’s own payment page and never charges the vault card', async () => {
    const BASKET = 'GC 3 TICKET ONLY\n\t1\t₦8000.00\tX\nBooking Fee\t₦200.00\nGrand Totals\n\t1\t₦8200.00\nTotal to pay by card\n\t\n₦8200.00\nBack\nConfirm';
    const SESSION = 'hjc03iafmk7llqkpa2jvs1lnaopeufcn';
    const BASKET_URL = `https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=${SESSION}&nodecorators=true&`;
    const genesisTerms = (): QuoteTerms => ({
      ...termsFor('card'),
      itemId: 'cinema:genesis:uyo',
      title: 'Genesis Ibom Tropicana. AVENGERS: DOOMSDAY. 2026-12-25 19:40.',
      cinema: {
        branchId: 'cinema:genesis:uyo',
        perfcode: '3340',
        bookUrl: 'https://genesiscinemas.com/ibom-tropicana-mall-uyo/booknow/3340/',
        film: 'AVENGERS: DOOMSDAY',
        date: '2026-12-25',
        time: '19:40',
        tickets: [{ name: 'GC 3 TICKET ONLY', quantity: 1 }],
        snacks: [],
        guest: GUEST,
      },
    });
    const phase: { step: 'actual_book' | 'enter_details' | 'show_basket' } = { step: 'actual_book' };
    const page = {
      url: () => 'https://genesiscinemas.com/ibom-tropicana-mall-uyo/booknow/3340/',
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
      getByText: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
      locator: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false, waitFor: async () => undefined, click: async () => undefined, fill: async () => undefined, evaluate: async () => 'input' }) }),
      frames: () => frames(),
    };
    const frame = (url: string, handlers: { click?: Record<string, () => void>; evaluate?: (fn: unknown, arg?: unknown) => unknown }) => ({
      url: () => url,
      page: () => page,
      waitForLoadState: async () => undefined,
      getByText: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
      getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => undefined }) }),
      locator: (selector: string) => {
        const locator = {
          count: async () => 1,
          isVisible: async () => true,
          waitFor: async () => undefined,
          fill: async () => undefined,
          click: async () => {
            handlers.click?.[selector]?.();
          },
          evaluate: async () => 'input',
          first: () => locator,
        };
        return locator;
      },
      evaluate: async (fn: unknown, arg?: unknown) => (handlers.evaluate ? handlers.evaluate(fn, arg) : ''),
    });
    const frames = () => {
      if (phase.step === 'actual_book') {
        return [frame('https://eu.internet-ticketing.com/sales/genuyo/actual_book?perfcode=3340&nodecorators=1', {
          click: { '#post-book-form-button2': () => { phase.step = 'enter_details'; } },
          evaluate: () => [],
        })];
      }
      if (phase.step === 'enter_details') {
        return [frame('https://eu.internet-ticketing.com/sales/genuyo/enter_details?perfcode=3340', {
          click: { '#details-continue-button1': () => { phase.step = 'show_basket'; } },
          evaluate: () => undefined,
        })];
      }
      return [frame(BASKET_URL, { evaluate: () => BASKET })];
    };
    const run = { page, open: async () => undefined, audit: async () => undefined } as unknown as Run;
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    let vaultCalls = 0;
    const countingVault: CardVault = {
      id: 'crossmint',
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => {
        vaultCalls += 1;
        throw new Error('the vault card must never be charged for a Genesis booking');
      },
      placeholder: async () => {
        vaultCalls += 1;
        throw new Error('the vault card must never be filled into Genesis');
      },
      status: async () => 'pending',
    };
    const cinema = new CinemaAdapter({ provider });
    const order = {
      id: `ord_${'d'.repeat(24)}`,
      merchant: 'cinema',
      title: 'Genesis Ibom Tropicana. AVENGERS: DOOMSDAY.',
      quantity: 1,
      total: naira('24000.00'),
      maxSpend: naira('25000.00'),
      approval: { challengeId: 'vault_ord', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
      merchantOrderRef: null,
      statusUrl: null,
    } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
    const result = await cinema.payByCard(order, { userId: 'u', city: 'Uyo', device: 'desktop' }, countingVault, undefined, genesisTerms());
    assert.equal(result.kind, 'pending', 'Genesis hands its payment page over; nothing is charged here');
    assert.equal(result.kind === 'pending' ? result.approvalUrl : null, BASKET_URL);
    assert.equal(result.merchantOrderRef, SESSION);
    assert.equal(result.statusUrl, BASKET_URL);
    assert.equal(vaultCalls, 0, 'the vault card is never prepared, filled or charged for Genesis');
  });
});

describe('a Crossmint vault fills the Nomba card form for a Viva order', () => {
  const CROSSMINT_CARD = { number: '4242424242424242', expirationMonth: 12, expirationYear: 2030, cvc: '123' };

  interface CrossmintCall {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: any;
  }

  async function crossmintFixture(options: { pendingNetwork?: boolean; encryptedJwe?: string; encryptedActive?: boolean } = {}) {
    const calls: CrossmintCall[] = [];
    let charged = false;
    const rails = options.pendingNetwork === true
      ? [
          { rail: 'agentic-token', provider: 'vic', status: 'pending_verification', credentialFormats: ['card'] },
          ...(options.encryptedActive === false
            ? []
            : [{ rail: 'encrypted-card', status: 'active', credentialFormats: ['card'] }]),
        ]
      : [{ rail: 'agentic-token', provider: 'vic', status: 'active', credentialFormats: ['card', 'network-token'] }];
    const intent = () => ({
      orderIntentId: 'oi_1',
      paymentMethodId: 'pm_1',
      status: 'active',
      amount: {
        total: '20000.00',
        spent: charged ? '20000.00' : '0.00',
        reserved: '0.00',
        available: charged ? '0.00' : '20000.00',
        currency: 'NGN',
      },
      merchant: { name: 'cinema', url: 'https://checkout.nomba.com', countryCode: 'NG' },
      rails,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    const server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => (raw += chunk));
      request.on('end', () => {
        const body = raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown);
        calls.push({ method: request.method ?? 'GET', path: request.url ?? '/', headers: request.headers, body });
        const send = (status: number, payload: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(payload));
        };
        if (request.method === 'POST' && request.url === '/order-intents') return send(200, intent());
        if (request.method === 'POST' && request.url === '/order-intents/oi_1/credentials') {
          charged = true;
          if (options.encryptedJwe !== undefined) {
            return send(200, {
              id: 'cred_enc',
              rail: 'encrypted-card',
              amount: { value: '20000.00', currency: 'NGN' },
              credential: { format: 'card', value: options.encryptedJwe },
            });
          }
          return send(200, {
            id: 'cred_1',
            rail: 'agentic-token',
            provider: 'vic',
            amount: { value: '20000.00', currency: 'NGN' },
            credential: { format: 'card', value: CROSSMINT_CARD },
          });
        }
        if (request.method === 'GET' && request.url === '/order-intents/oi_1') return send(200, intent());
        return send(404, { message: 'not found' });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      origin: `http://127.0.0.1:${port}`,
      calls,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  function crossmintVault(origin: string, privateKey?: string): CrossmintVault {
    return new CrossmintVault({
      clientKey: 'ck_test_1',
      jwtFor: () => 'jwt_1',
      paymentMethodFor: async () => 'pm_1',
      baseUrl: origin,
      consentSecret: approvalSecret,
      ...(privateKey === undefined ? {} : { privateKey }),
    });
  }

  function fakeNombaRun(filled: Array<[string, string]>, opened: string[], audits: string[]): Run {
    return {
      page: {
        url: () => 'https://checkout.nomba.com/pay/abc12345',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: () => ({ first: () => ({ count: async () => 1, click: async () => undefined }) }),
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
  }

  it('fills the Nomba card form with the Crossmint card after the order passkey approval', async () => {
    const fixture = await crossmintFixture();
    try {
      const filled: Array<[string, string]> = [];
      const opened: string[] = [];
      const audits: string[] = [];
      const run = fakeNombaRun(filled, opened, audits);
      const provider: BrowserProvider = {
        run: async (context, work) => {
          assert.ok(context.allowlist.includes('nomba.com'));
          return work(run);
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
        id: `ord_${'e'.repeat(24)}`,
        merchant: 'cinema',
        title: 'Viva Enugu. The Angry Birds Movie 3.',
        quantity: 2,
        total: naira('20000.00'),
        maxSpend: naira('20000.00'),
        userRefHash: 'u'.repeat(43),
        termsHash: 'h'.repeat(43),
        approval: { challengeId: 'passkey_1', verifiedAt: Date.now(), termsHash: 'h'.repeat(43) },
      } as unknown as Parameters<CinemaAdapter['payByCard']>[0];
      const result = await cinema.payByCard(order, { userId: 'u', city: 'Enugu', device: 'desktop' }, crossmintVault(fixture.origin), undefined, termsFor('card'));
      assert.equal(booked, 1);
      assert.equal(result.kind, 'paid');
      assert.equal(result.merchantOrderRef, 'bk_1');
      assert.equal(result.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
      assert.deepEqual(opened, ['https://checkout.nomba.com/pay/abc12345']);
      assert.deepEqual(filled, [
        ['input[autocomplete="cc-number"]', '4242424242424242'],
        ['input[autocomplete="cc-exp"]', '12/30'],
        ['input[autocomplete="cc-csc"]', '123'],
      ]);
      assert.ok(audits.includes('card_injected'));
      const created = fixture.calls.find((call) => call.method === 'POST' && call.path === '/order-intents');
      assert.ok(created, 'the Crossmint order intent was created');
      assert.deepEqual(created.body.amount, { value: '20000.00', currency: 'NGN' });
      assert.equal(created.body.paymentMethodId, 'pm_1');
      assert.equal(created.headers['x-api-key'], 'ck_test_1');
      assert.equal(created.headers.authorization, 'Bearer jwt_1');
      const minted = fixture.calls.find((call) => call.method === 'POST' && call.path === '/order-intents/oi_1/credentials');
      assert.ok(minted, 'the Crossmint card credential was minted');
      assert.equal(minted.body.rail, 'agentic-token');
    } finally {
      await fixture.close();
    }
  });

  it('pays a Viva card order with the Crossmint card after the person approves the order with their passkey', async () => {
    const fixture = await crossmintFixture();
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-crossmint-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const developerId = developer.id;
    const apiKey = developer.apiKey;
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
    }));
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: crossmintVault(fixture.origin),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'c'.repeat(24)}`;
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'crossmint-cinema-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      assert.match(String(created.body.approval_url), /\/approve\?order=/, 'the person approves the order with their passkey first');
      const refused = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error, 'approval_required');
      assert.equal(filled.length, 0, 'nothing is filled before the passkey approval');
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'paid', JSON.stringify(read.body));
      assert.deepEqual(filled, [
        ['input[autocomplete="cc-number"]', '4242424242424242'],
        ['input[autocomplete="cc-exp"]', '12/30'],
        ['input[autocomplete="cc-csc"]', '123'],
      ]);
      const placed = await db.order(developerId, orderId);
      assert.equal(placed.status, 'placed');
      assert.equal(placed.merchantOrderRef, 'bk_1');
      assert.equal(placed.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('hands the booking’s payment page over when the vault cannot fill the card, and a retry never books again', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-handoff-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const developerId = developer.id;
    const apiKey = developer.apiKey;
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    let booked = 0;
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: `bk_${booked}`, paymentUrl: `https://checkout.nomba.com/pay/abc1234${booked}` };
      },
    }));
    // A vault that cannot mint the card after the booking exists: the booking is
    // real, so the person is handed the cinema's own payment page instead of a
    // failed order and a retry that would book the seats a second time.
    const refusingVault: CardVault = {
      id: 'sapiom',
      enabled: true,
      merchantCheck: async () => 'supported',
      prepare: async () => {
        throw new CommerceError('rail_unavailable', 'the vault could not mint a card credential');
      },
      placeholder: async () => {
        throw new Error('not reached');
      },
      status: async () => 'unknown',
    };
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: refusingVault,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'h'.repeat(24)}`;
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'cinema-handoff-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'pending', JSON.stringify(read.body));
      assert.equal(read.body.approval_url, 'https://checkout.nomba.com/pay/abc12341', 'the cinema’s own payment page is the handoff');
      assert.match(String(read.body.next_step), /Send this payment page link to the person/);
      assert.equal(booked, 1, 'one booking was made');
      assert.deepEqual(filled, [], 'no card was filled');
      const placed = await db.order(developerId, orderId);
      assert.equal(placed.status, 'awaiting_user', 'the order still waits for the person to pay on the page');
      assert.equal(placed.merchantOrderRef, 'bk_1', 'the booking is kept on the order');
      assert.equal(placed.statusUrl, 'https://checkout.nomba.com/pay/abc12341');

      // Asking again answers the same page and never books the seats again.
      const again = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.status, 'pending');
      assert.equal(again.body.approval_url, 'https://checkout.nomba.com/pay/abc12341');
      assert.equal(booked, 1, 'the retry reused the booking instead of booking again');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the booking when the vault has no card yet, so adding one resumes the same booking', async () => {
    const fixture = await crossmintFixture();
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-savecard-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const developerId = developer.id;
    const apiKey = developer.apiKey;
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    let booked = 0;
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: `bk_${booked}`, paymentUrl: `https://checkout.nomba.com/pay/abc1234${booked}` };
      },
    }));
    const noCardVault = new CrossmintVault({
      clientKey: 'ck_test_1',
      jwtFor: () => 'jwt_1',
      paymentMethodFor: async () => null,
      baseUrl: fixture.origin,
      consentSecret: approvalSecret,
    });
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: noCardVault,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'k'.repeat(24)}`;
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'cinema-savecard-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'pending', JSON.stringify(read.body));
      assert.match(String(read.body.add_card_url), /\/crossmint\/card\?/, 'the add-card link is handed over');
      assert.equal(booked, 1, 'the booking was made before the card step');
      const kept = await db.order(developerId, orderId);
      assert.equal(kept.merchantOrderRef, 'bk_1', 'the booking is kept on the order');
      assert.equal(kept.statusUrl, 'https://checkout.nomba.com/pay/abc12341');
      const again = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.add_card_url, read.body.add_card_url);
      assert.equal(booked, 1, 'asking again never books the seats twice');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('pays with the encrypted card after one passkey approval while the network rail waits for its own', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwk = crossmintEncryptionPublicKey(pem);
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', ext: true },
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    );
    const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(CROSSMINT_CARD)))
      .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', typ: 'JWE' })
      .encrypt(key);
    const fixture = await crossmintFixture({ pendingNetwork: true, encryptedJwe: jwe });
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-crossmint-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const developerId = developer.id;
    const apiKey = developer.apiKey;
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
    }));
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: crossmintVault(fixture.origin, pem),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'c'.repeat(24)}`;
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'crossmint-cinema-encrypted-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'paid', JSON.stringify(read.body));
      assert.equal(read.body.approval_url, undefined, 'no second passkey link: the order passkey approval was the one approval');
      assert.deepEqual(filled, [
        ['input[autocomplete="cc-number"]', '4242424242424242'],
        ['input[autocomplete="cc-exp"]', '12/30'],
        ['input[autocomplete="cc-csc"]', '123'],
      ]);
      const minted = fixture.calls.find((call_) => call_.method === 'POST' && call_.path === '/order-intents/oi_1/credentials');
      assert.equal(minted?.body.rail, 'encrypted-card');
      const placed = await db.order(developerId, orderId);
      assert.equal(placed.status, 'placed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('does not ask for a second Crossmint verification when the encrypted card cannot fill Nomba', async () => {
    const fixture = await crossmintFixture({ pendingNetwork: true, encryptedActive: false });
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-crossmint-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
    }));
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: crossmintVault(fixture.origin, pem),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': developer.apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'e'.repeat(24)}`;
      await db.rememberQuote(developer.id, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'crossmint-cinema-no-rail-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.match(String(created.body.paying), /vault card is filled into Nomba/);
      const orderId = String(created.body.order_id);
      const stored = await db.order(developer.id, orderId);
      await db.recordEvent(developer.id, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'pending', JSON.stringify(read.body));
      assert.equal(read.body.approval_url, undefined, 'a passkey-approved Viva fill does not mint a second verification link');
      assert.match(String(read.body.reason), /encrypted-card rail is not active/);
      assert.equal(read.body.rail, 'encrypted-card');
      assert.equal(filled.length, 0, 'nothing was filled into Nomba');
      assert.equal(
        fixture.calls.some((call_) => call_.path === '/order-intents/oi_1/credentials'),
        false,
        'no card credential is minted when the encrypted rail cannot carry the fill',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('asks the network to verify when the order passkey approval is old, never charging on the encrypted-card fallback', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwk = crossmintEncryptionPublicKey(pem);
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', ext: true },
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    );
    const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(CROSSMINT_CARD)))
      .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', typ: 'JWE' })
      .encrypt(key);
    const fixture = await crossmintFixture({ pendingNetwork: true, encryptedJwe: jwe });
    const directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-crossmint-'));
    const db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    const developerId = developer.id;
    const apiKey = developer.apiKey;
    const filled: Array<[string, string]> = [];
    const opened: string[] = [];
    const audits: string[] = [];
    const run = fakeNombaRun(filled, opened, audits);
    const provider: BrowserProvider = { run: async (_context, work) => work(run) };
    const registry = new AdapterRegistry();
    registry.register(new CinemaAdapter({
      provider,
      showtime: async () => SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
    }));
    const server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: crossmintVault(fixture.origin, pem),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (route: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    try {
      const quoteId = `qte_${'d'.repeat(24)}`;
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await call('/v1/orders', {
        quote_id: quoteId,
        idempotency_key: 'crossmint-cinema-stale-1',
        max_spend: { amount: '20000.00', currency: 'NGN' },
        user_ref: USER_REF,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const orderId = String(created.body.order_id);
      const stored = await db.order(developerId, orderId);
      // The passkey approval is real but older than the window it may stand in
      // for the card network's own verification.
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now() - 35 * 60_000, termsHash: stored.termsHash },
      });
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'pending', JSON.stringify(read.body));
      assert.match(String(read.body.approval_url), /\/crossmint\/verify\?/);
      assert.match(String(read.body.approval_url), /intent=oi_1/);
      assert.equal(
        fixture.calls.some((call_) => call_.path === '/order-intents/oi_1/credentials'),
        false,
        'no encrypted card is minted on an old approval',
      );
      assert.deepEqual(filled, []);
      const placed = await db.order(developerId, orderId);
      assert.equal(placed.status, 'awaiting_user');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  });
});

describe('the cinema API pays on the cinema page with consent', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let developerId: string;
  let server: ReturnType<typeof createApiServer>;
  const seen: Array<{ orderId: string; terms: QuoteTerms | undefined }> = [];
  let transferFails = 0;
  let transferCalls = 0;
  let transferAmount = naira('20000.00');
  let transferCurrency = 'NGN';
  let cardAmount: ReturnType<typeof naira> | undefined;
  let handsOff = false;
  const BASKET_URL = 'https://eu.internet-ticketing.com/sales/genuyo/show_basket?sessionid_websales=abc12345&nodecorators=true&';
  let paymentVerdict: 'paid' | 'pending' | 'failed' = 'pending';

  const cinemaAdapter = (): MerchantAdapter => ({
    id: 'cinema',
    modes: ['handoff'],
    rails: ['paystack', 'card_vault', 'bank_transfer'],
    allowlist: ['web.vivacinemas.com'],
    selfPays: true,
    handsOff: () => handsOff,
    search: async () => ({ items: [], cached: false }),
    item: async () => ({}) as never,
    quote: async () => ({}) as never,
    startOrder: async () => ({ merchantOrderId: 'bk_1', url: 'https://checkout.nomba.com/pay/abc12345' }),
    getStatus: async () => null,
    payByCard: async (order, _context, _vault, _item, terms) => {
      seen.push({ orderId: order.id, terms });
      if (handsOff) {
        return {
          kind: 'pending',
          transactionId: 'handoff_abc12345',
          approvalUrl: BASKET_URL,
          merchantOrderRef: 'abc12345',
          statusUrl: BASKET_URL,
          amount: naira('20200.00'),
        };
      }
      return {
        kind: 'paid',
        transactionId: 'card_1',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        merchantOrderRef: 'bk_1',
        statusUrl: 'https://checkout.nomba.com/pay/abc12345',
        ...(cardAmount === undefined ? {} : { amount: cardAmount }),
      };
    },
    placeTransfer: async (order, _context, terms) => {
      seen.push({ orderId: order.id, terms });
      transferCalls += 1;
      if (handsOff) {
        return {
          handoff: { url: BASKET_URL, amount: naira('20200.00') },
          placed: { orderNumber: 'abc12345', confirmed: false, statusUrl: BASKET_URL },
        };
      }
      if (transferFails > 0) {
        transferFails -= 1;
        throw new CommerceError('store_unavailable', 'the cinema payment page did not state its bank account just now', {
          merchant_order_ref: 'bk_1',
          status_url: 'https://checkout.nomba.com/pay/abc12345',
        });
      }
      return {
        instruction: {
          kind: 'transfer',
          method: 'Bank transfer',
          bank: 'Nombank MFB',
          accountName: 'VIVA CINEMAS LTD',
          accountNumber: '7311061265',
          amount: { currency: transferCurrency as 'NGN', units: transferAmount.units },
          reference: 'ref-1',
        },
        placed: { orderNumber: order.merchantOrderRef ?? 'bk_1', confirmed: false, statusUrl: order.statusUrl ?? 'https://checkout.nomba.com/pay/abc12345' },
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
      readPayment: async () => ({ verdict: paymentVerdict, evidence: `Nomba said ${paymentVerdict}.` }),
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

  async function orderFor(paymentMethod: string, key: string, ceiling = '20000.00', branchId = 'cinema:viva:enugu'): Promise<{ orderId: string; approvalUrl: string | undefined }> {
    const quoteId = `qte_${key.replace(/[^a-z0-9]/gi, '').padEnd(24, '0').slice(0, 24)}`;
    await db.rememberQuote(developerId, quoteId, termsFor(paymentMethod, branchId));
    const created = await call('/v1/orders', {
      quote_id: quoteId,
      idempotency_key: key,
      max_spend: { amount: ceiling, currency: 'NGN' },
      user_ref: USER_REF,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.payment_method, paymentMethod);
    const orderId = String(created.body.order_id);
    if (paymentMethod === 'card') {
      // A card is charged only after the person approved this exact order with
      // their passkey; the test approves it the way the approval page does.
      assert.match(String(created.body.approval_url), /\/approve\?order=/, 'a card order opens the order approval page');
      const stored = await db.order(developerId, orderId);
      await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
        approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
      });
    } else {
      assert.equal(created.body.approval_url, undefined, 'no approval page is opened for a bank transfer');
    }
    return { orderId, approvalUrl: created.body.approval_url };
  }

  it('pays the card on the cinema page with no approval page of ours, and places the booking once it pays', async () => {
    const { orderId, approvalUrl } = await orderFor('card', 'cinema-card-1');
    assert.match(String(approvalUrl), /\/approve\?order=/);
    const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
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

  it('hands a cinema card order to the cinema payment page when the card vault is off', async () => {
    let sawVault: string | null = null;
    const offRegistry = new AdapterRegistry();
    offRegistry.register({
      ...cinemaAdapter(),
      payByCard: async (order, _context, cardVault, _item, terms) => {
        seen.push({ orderId: order.id, terms });
        sawVault = cardVault.id;
        return {
          kind: 'pending',
          transactionId: 'handoff_bk_1',
          approvalUrl: 'https://checkout.nomba.com/pay/abc12345',
          merchantOrderRef: 'bk_1',
          statusUrl: 'https://checkout.nomba.com/pay/abc12345',
        };
      },
    });
    const offServer = createApiServer({
      store: db,
      registry: offRegistry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: new DisabledVault(),
      readPayment: async () => ({ verdict: 'pending', evidence: 'Nomba said pending.' }),
    });
    await new Promise<void>((resolve) => offServer.listen(0, '127.0.0.1', resolve));
    const offBase = `http://127.0.0.1:${(offServer.address() as { port: number }).port}`;
    try {
      const quoteId = 'qte_cinemavaultoff00000001';
      await db.rememberQuote(developerId, quoteId, termsFor('card'));
      const created = await fetch(`${offBase}/v1/orders`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          quote_id: quoteId,
          idempotency_key: 'cinema-vault-off-1',
          max_spend: { amount: '20000.00', currency: 'NGN' },
          user_ref: USER_REF,
        }),
      });
      const order = (await created.json()) as Record<string, any>;
      assert.equal(created.status, 201, JSON.stringify(order));
      const started = await fetch(`${offBase}/v1/orders/${order.order_id}/pay-card`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ user_ref: USER_REF }),
      });
      const startedBody = (await started.json()) as Record<string, any>;
      assert.equal(started.status, 200, JSON.stringify(startedBody));
      let read = { status: started.status, body: startedBody };
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const response = await fetch(`${offBase}/v1/orders/${order.order_id}/pay-card`, {
          headers: { 'x-api-key': apiKey },
        });
        read = { status: response.status, body: (await response.json()) as Record<string, any> };
      }
      assert.equal(read.body.status, 'pending');
      assert.equal(read.body.approval_url, 'https://checkout.nomba.com/pay/abc12345');
      assert.match(String(read.body.next_step), /Send this payment page link to the person/);
      assert.equal(sawVault, 'none');
      const stored = await db.order(developerId, String(order.order_id));
      assert.equal(stored.merchantOrderRef, 'bk_1');
      assert.equal(stored.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    } finally {
      await new Promise<void>((resolve) => offServer.close(() => resolve()));
    }
  });

  it('hands a Genesis order Genesis’s own payment page as payment_url, with the vault card never charged', async () => {
    handsOff = true;
    const preparedBefore = vaultPrepares;
    try {
      const { orderId, approvalUrl } = await orderFor('card', 'cinema-handoff-1', '25000.00', 'cinema:genesis:lekki-purple');
      assert.match(String(approvalUrl), /\/approve\?order=/);
      const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      let read = started;
      for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        read = await call(`/v1/orders/${orderId}/pay-card`);
      }
      assert.equal(read.body.status, 'pending');
      assert.equal(read.body.payment_url, BASKET_URL, 'the Genesis payment page is payment_url');
      assert.equal(read.body.approval_url, undefined, 'the payment page is not an approval link');
      assert.match(String(read.body.next_step), /pay on Genesis’s own payment page by card/);
      assert.equal(vaultPrepares, preparedBefore, 'the vault card was never prepared for the Genesis booking');
      const order = await db.order(developerId, orderId);
      assert.equal(order.total.units, 2_020_000, 'the stored total follows the basket total');
      assert.equal(order.merchantOrderRef, 'abc12345');
      assert.equal(order.statusUrl, BASKET_URL);

      const account = await orderFor('account', 'cinema-handoff-2', '25000.00', 'cinema:genesis:lekki-purple');
      const placed = await call(`/v1/orders/${account.orderId}/place-transfer`, { user_ref: USER_REF });
      assert.equal(placed.status, 200, JSON.stringify(placed.body));
      assert.equal(placed.body.payment_url, BASKET_URL);
      assert.equal(placed.body.instruction, undefined);
      assert.match(String(placed.body.next_step), /pay on Genesis’s own payment page by card/);
    } finally {
      handsOff = false;
    }
  });

  it('keeps the stored total at the basket total the cinema page stated, and waits for a fresh approval before it is paid', async () => {
    const { orderId } = await orderFor('card', 'cinema-card-total-1', '25000.00');
    cardAmount = naira('20200.00');
    const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let read = started;
    for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      read = await call(`/v1/orders/${orderId}/pay-card`);
    }
    cardAmount = undefined;
    // The page charged 20200, not the 20000 the person approved: the total is
    // recorded and its terms bound, and the order waits for a fresh approval.
    assert.equal(read.body.status, 'pending', JSON.stringify(read.body));
    assert.equal(read.body.approval_required, true);
    assert.match(String(read.body.approval_url), /\/approve\?order=/);
    assert.deepEqual(read.body.charged, { currency: 'NGN', units: 2_020_000 });
    let order = await db.order(developerId, orderId);
    assert.equal(order.total.units, 2_020_000);
    assert.equal(order.status, 'awaiting_user');
    assert.equal(order.receipt, null);
    // The person approves the new total: the same charge is recorded paid, once.
    await db.recordEvent(developerId, orderId, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'test_approval_2', verifiedAt: Date.now(), termsHash: order.termsHash },
    });
    const recorded = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
    let paid = recorded;
    for (let attempt = 0; attempt < 50 && paid.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      paid = await call(`/v1/orders/${orderId}/pay-card`);
    }
    assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
    order = await db.order(developerId, orderId);
    assert.equal(order.status, 'paid');
    assert.equal(order.total.units, 2_020_000);
  });

  it('returns the bank account details for an account order, with no approval page, and advances it when the page says paid', async () => {
    const { orderId } = await orderFor('account', 'cinema-account-1');
    const placed = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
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
    let order = await db.order(developerId, orderId);
    assert.equal(order.status, 'awaiting_user', 'nothing is paid until the person transfers');
    assert.equal(order.merchantOrderRef, 'bk_1');
    assert.equal(order.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    assert.equal(order.selfPays, true);
    // The person has not paid yet: the page says pending and nothing moves.
    paymentVerdict = 'pending';
    const waiting = await call(`/v1/orders/${orderId}/observe`, {});
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.equal(waiting.body.status, 'awaiting_user');
    assert.deepEqual(waiting.body.advanced, []);
    // The person transfers: the cinema's own page says paid, and the order advances
    // without any approval page of ours.
    paymentVerdict = 'paid';
    const observed = await call(`/v1/orders/${orderId}/observe`, {});
    assert.equal(observed.status, 200, JSON.stringify(observed.body));
    assert.equal(observed.body.status, 'placed');
    assert.deepEqual(observed.body.advanced, ['paid', 'placed']);
    order = await db.order(developerId, orderId);
    assert.equal(order.status, 'placed');
  });

  it('refuses pay-vault, place and pay-card on an account order, pointing at the cinema payment page', async () => {
    const card = await orderFor('card', 'cinema-refuse-1');
    const vaultPay = await call(`/v1/orders/${card.orderId}/pay-vault`, { user_ref: USER_REF });
    assert.equal(vaultPay.status, 422);
    assert.equal(vaultPay.body.error, 'merchant_unsupported');
    assert.match(String(vaultPay.body.message), /pay-card|place-transfer/);
    const place = await call(`/v1/orders/${card.orderId}/place`, { user_ref: USER_REF });
    assert.equal(place.status, 422);
    assert.equal(place.body.error, 'merchant_unsupported');
    assert.match(String(place.body.message), /pay-card|place-transfer/);
    const account = await orderFor('account', 'cinema-refuse-2');
    const cardOnAccount = await call(`/v1/orders/${account.orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(cardOnAccount.status, 422);
    assert.equal(cardOnAccount.body.error, 'merchant_unsupported');
    assert.match(String(cardOnAccount.body.message), /place-transfer/);
  });

  it('keeps the booking when the account could not be read, and reuses it on retry', async () => {
    const { orderId } = await orderFor('account', 'cinema-retry-1');
    transferFails = 1;
    const before = transferCalls;
    const failed = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.error, 'store_unavailable');
    let order = await db.order(developerId, orderId);
    assert.equal(order.merchantOrderRef, 'bk_1', 'the booking the cinema already numbered stays on the order');
    assert.equal(order.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    const retried = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(transferCalls - before, 2);
    order = await db.order(developerId, orderId);
    assert.equal(order.merchantOrderRef, 'bk_1');
  });

  it('refuses a cinema checkout above the approved ceiling and keeps the stored total when the basket differs within it', async () => {
    const { orderId } = await orderFor('account', 'cinema-cap-1', '25000.00');
    transferAmount = naira('26000.00');
    const over = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
    assert.equal(over.status, 402, JSON.stringify(over.body));
    assert.equal(over.body.error, 'spend_cap');
    let order = await db.order(developerId, orderId);
    assert.equal(order.total.units, 2_000_000, 'the stored total is unchanged when the checkout is refused');
    // A basket that adds a booking fee within the ceiling is what the person pays.
    transferAmount = naira('20200.00');
    const within = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
    assert.equal(within.status, 200, JSON.stringify(within.body));
    order = await db.order(developerId, orderId);
    assert.equal(order.total.units, 2_020_000);
    transferAmount = naira('20000.00');
  });

  it('pays a card order after its quote expired while the person was approving', async () => {
    const { orderId } = await orderFor('card', 'cinema-card-expired');
    // The quote's ninety seconds pass before the card step runs.
    const quoteId = `qte_${'cinemacardexpired'.padEnd(24, '0').slice(0, 24)}`;
    await db.rememberQuote(developerId, quoteId, { ...termsFor('card'), expiresAt: Date.now() - 1_000 });
    const started = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let read = started;
    for (let attempt = 0; attempt < 50 && read.body.status === 'paying'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      read = await call(`/v1/orders/${orderId}/pay-card`);
    }
    assert.equal(read.body.status, 'paid');
    const call_ = seen.find((entry) => entry.orderId === orderId);
    assert.equal(call_?.terms?.cinema?.showtimeId, SHOWTIME.id, 'the booking survives the quote expiring');
    assert.equal(call_?.terms?.cinema?.tickets[0]?.name, 'Ticket, Popcorn & Ice cream(BB)');
  });

  it('refuses to pay or place an order that has already failed', async () => {
    const { orderId } = await orderFor('card', 'cinema-card-failed');
    await db.recordEvent(developerId, orderId, { type: 'failed', actor: 'system' }, { now: Date.now() });
    const card = await call(`/v1/orders/${orderId}/pay-card`, { user_ref: USER_REF });
    assert.equal(card.status, 409, JSON.stringify(card.body));
    assert.equal(card.body.error, 'conflict');
    const transfer = await call(`/v1/orders/${orderId}/place-transfer`, { user_ref: USER_REF });
    assert.equal(transfer.status, 409, JSON.stringify(transfer.body));
    assert.equal(transfer.body.error, 'conflict');
  });
});

describe('a vault with its own approval gate still waits on the order passkey approval', () => {
  let db: Store;
  let directory: string;
  let base: string;
  let apiKey: string;
  let developerId: string;
  let server: ReturnType<typeof createApiServer>;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-cinema-sapiom-'));
    db = new Store(path.join(directory, 'cinema.db'));
    const developer = await db.registerDeveloper({ name: 'Cinema', testMode: true });
    developerId = developer.id;
    apiKey = developer.apiKey;
    const registry = new AdapterRegistry();
    registry.register({
      id: 'cinema',
      modes: ['handoff'],
      rails: ['paystack', 'card_vault', 'bank_transfer'],
      allowlist: ['web.vivacinemas.com'],
      selfPays: true,
      search: async () => ({ items: [], cached: false }),
      item: async () => ({}) as never,
      quote: async () => ({}) as never,
      startOrder: async () => ({ merchantOrderId: 'bk_1' }),
      getStatus: async () => null,
      payByCard: async () => ({
        kind: 'paid',
        transactionId: 'card_1',
        injection: { filled: ['number', 'expiry', 'cvc'], expiryCombined: true },
        merchantOrderRef: 'bk_1',
        statusUrl: 'https://checkout.nomba.com/pay/abc12345',
      }),
    } as MerchantAdapter);
    server = createApiServer({
      store: db,
      registry,
      userSalt,
      approvalSecret,
      reviewBaseUrl: 'https://review.bailey.test/approve',
      caps: () => caps,
      vault: { ...vault, id: 'sapiom' },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('asks for the order passkey approval before the vault card is charged', async () => {
    const quoteId = 'qte_sapiom0000000000000000';
    await db.rememberQuote(developerId, quoteId, termsFor('card'));
    const created = await fetch(`${base}/v1/orders`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ quote_id: quoteId, idempotency_key: 'sapiom-card-1', max_spend: { amount: '20000.00', currency: 'NGN' }, user_ref: USER_REF }),
    });
    const body = (await created.json()) as Record<string, any>;
    assert.equal(created.status, 201, JSON.stringify(body));
    assert.match(String(body.approval_url), /\/approve\?order=/, 'the person approves the order with their passkey first');
    const refused = await fetch(`${base}/v1/orders/${body.order_id}/pay-card`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ user_ref: USER_REF }),
    });
    const refusedBody = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 409, JSON.stringify(refusedBody));
    assert.equal(refusedBody.error, 'approval_required');
    assert.match(String(refusedBody.approval_url), /\/approve\?order=/);
    const stored = await db.order(developerId, String(body.order_id));
    await db.recordEvent(developerId, stored.id, { type: 'approval_verified', actor: 'human' }, {
      approval: { challengeId: 'test_approval', verifiedAt: Date.now(), termsHash: stored.termsHash },
    });
    const started = await fetch(`${base}/v1/orders/${body.order_id}/pay-card`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ user_ref: USER_REF }),
    });
    assert.equal(started.status, 200, await started.text());
  });
});
