import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, type StoredOrder } from '../src/core/store.ts';
import { AdapterRegistry, type MerchantAdapter, type MerchantContext, type MerchantOrderRef, type QuoteRequest, type QuoteTerms, type SearchResult, type StartOrderRequest } from '../src/core/merchant.ts';
import type { Address, CinemaBooking } from '../src/core/merchant.ts';
import { parseMoney, type Money } from '../src/core/money.ts';
import { CommerceError } from '../src/core/errors.ts';
import { verifyCardConsent, type CardConsent } from '../src/core/consent.ts';
import { Worker } from '../src/jobs/worker.ts';
import {
  formatSmokeReport,
  runCheckoutsSmoke,
  type CheckoutsSmokeDeps,
  type CheckoutsSmokeReport,
  type SmokeConfig,
} from '../src/jobs/smoke.ts';
import type { BrowserProvider, Run, RunContext } from '../src/browser/session.ts';
import type { CardVault, CardVaultPurchase } from '../src/payments/vault.ts';
import type { CardCheckoutResult } from '../src/payments/cardcheckout.ts';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
import { lagosLabel, type VivaShowing, type VivaShowtime } from '../src/merchants/cinema/viva.ts';
import type { NombaTransferDetails } from '../src/payments/pagewatch.ts';

const approvalSecret = 'a'.repeat(40);
const userSalt = 's'.repeat(32);
const NOW = Date.parse('2027-01-01T09:00:00Z');

const VIVA_SLOT = { date: '2027-01-01', time: '14:00' };
const VIVA_SHOWING: VivaShowing = {
  branchId: 'cinema:viva:ikeja',
  film: 'The Angry Birds Movie 3',
  when: lagosLabel(VIVA_SLOT.date, VIVA_SLOT.time),
  screen: 'Screen 2',
  tickets: [{ name: 'Regular', naira: 7500 }],
  showtimeId: 'st_1',
  startTime: '2027-01-01T13:00:00Z',
};

const GENESIS_SLOT = { date: '2027-01-02', time: '14:30' };
const GENESIS_BOOK_URL = 'https://genesiscinemas.com/booknow/998877';
const GENESIS_SHOWING: VivaShowing = {
  branchId: 'cinema:genesis:lekki-purple',
  film: 'Moana 2',
  when: lagosLabel(GENESIS_SLOT.date, GENESIS_SLOT.time),
  screen: '',
  tickets: [],
  perfcode: '998877',
  bookUrl: GENESIS_BOOK_URL,
};

const GUEST = { name: 'Bailey Smoke', firstName: 'Bailey', lastName: 'Smoke', email: 'smoke@bailey.example', phone: '+2348012345678' };
const ADDRESS: Address = { name: 'Bailey Smoke', phone: '+2348012345678', street: '1 Marina Road', city: 'Lagos', state: 'Lagos', country: 'NG' };

const naira = (value: string): Money => parseMoney(value, 'NGN');
const dollars = (value: string): Money => parseMoney(value, 'USD');

function termsFor(request: QuoteRequest, input: { merchant: string; total: Money; title: string; paymentMethod: string; cinema?: CinemaBooking }): QuoteTerms {
  return {
    merchant: input.merchant,
    itemId: request.itemId,
    title: input.title,
    quantity: request.quantity,
    unitPrice: input.total,
    subtotal: input.total,
    fees: { delivery: { currency: input.total.currency, units: 0 }, service: { currency: input.total.currency, units: 0 }, other: [] },
    total: input.total,
    totalIsFinal: true,
    paymentMethod: input.paymentMethod,
    mode: request.mode,
    delivery: { summary: 'smoke', targetHash: 'h'.repeat(43) },
    ...(input.cinema === undefined ? {} : { cinema: input.cinema }),
    createdAt: NOW,
    expiresAt: NOW + 90_000,
  };
}

function cinemaFor(request: QuoteRequest, bookUrl = GENESIS_BOOK_URL, perfcode = '998877'): CinemaBooking {
  const showing = request.showing!;
  const guest = request.guest!;
  const genesis = request.itemId.includes(':genesis:');
  return {
    branchId: request.itemId,
    ...(genesis ? { perfcode, bookUrl } : { showtimeId: 'st_1' }),
    film: showing.film,
    date: showing.date,
    time: showing.time,
    tickets: [{ name: showing.ticketType ?? 'Regular', quantity: showing.tickets }],
    snacks: [],
    guest: { firstName: guest.firstName ?? '', lastName: guest.lastName ?? '', email: guest.email, phone: guest.phone },
  };
}

class FakeVault implements CardVault {
  readonly id: CardVault['id'];
  readonly enabled = true;
  readonly prepareResult: { transactionId: string; nextAction: string; approvalUrl?: string; reason?: string; rail?: string };
  prepares = 0;
  placeholders = 0;
  lastPurchase: CardVaultPurchase | null = null;

  constructor(
    id: CardVault['id'] = 'sapiom',
    prepareResult: { transactionId: string; nextAction: string; approvalUrl?: string; reason?: string; rail?: string } = {
      transactionId: 'tx_1',
      nextAction: 'payment_ready',
      rail: 'encrypted-card',
    },
  ) {
    this.id = id;
    this.prepareResult = prepareResult;
  }

  async merchantCheck(): Promise<'supported'> {
    return 'supported';
  }

  async prepare(purchase: CardVaultPurchase): Promise<{ transactionId: string; nextAction: string; approvalUrl?: string; reason?: string; rail?: string }> {
    this.prepares += 1;
    this.lastPurchase = purchase;
    return this.prepareResult;
  }

  async placeholder(): Promise<never> {
    this.placeholders += 1;
    throw new Error('the smoke must stop before the card is filled');
  }

  async status(): Promise<'pending'> {
    return 'pending';
  }
}

class FakeCrossmint implements MerchantAdapter {
  readonly id = 'crossmint';
  readonly modes = ['handoff'] as const;
  readonly rails = ['card_vault'] as const;
  readonly allowlist: readonly string[] = [];
  readonly vault: CardVault;
  readonly #start: (request: StartOrderRequest) => Promise<MerchantOrderRef>;
  readonly #quote: (request: QuoteRequest) => Promise<QuoteTerms>;
  quotes = 0;
  orders = 0;
  lastRequest: StartOrderRequest | null = null;
  consentVerdict: ReturnType<typeof verifyCardConsent> | null = null;
  abortSeen = false;

  constructor(
    vault: CardVault,
    start?: (request: StartOrderRequest) => Promise<MerchantOrderRef>,
    quote?: (request: QuoteRequest) => Promise<QuoteTerms>,
  ) {
    this.vault = vault;
    this.#start = start ?? (async () => {
      throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-vault again. Nothing was charged by this attempt.', { lease_lost: true });
    });
    this.#quote = quote ?? (async (request) => termsFor(request, { merchant: 'crossmint', total: dollars('19.99'), title: 'Latte Mug - Woodland Critters', paymentMethod: 'vaulted_card' }));
  }

  async search(): Promise<SearchResult> {
    return { items: [], cached: false };
  }

  async item(): Promise<never> {
    throw new Error('not used');
  }

  async quote(request: QuoteRequest): Promise<QuoteTerms> {
    this.quotes += 1;
    return this.#quote(request);
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    this.orders += 1;
    this.lastRequest = request;
    this.abortSeen = request.abort?.() === true;
    this.consentVerdict = request.cardConsent === undefined
      ? null
      : verifyCardConsent({
          secret: approvalSecret,
          consent: request.cardConsent,
          expected: {
            total: request.terms.total,
            orderId: request.orderId ?? '',
            termsHash: request.termsHash ?? '',
            userRefHash: request.userRefHash,
            now: NOW,
          },
        });
    return this.#start(request);
  }

  async getStatus(): Promise<null> {
    return null;
  }
}

class FakeCinema implements MerchantAdapter {
  readonly id = 'cinema';
  readonly modes = ['handoff'] as const;
  readonly rails = ['bank_transfer', 'card_vault'] as const;
  readonly allowlist = ['nomba.com'] as const;
  readonly selfPays = true;
  cardCalls = 0;
  transferCalls = 0;
  lastVault: CardVault | null = null;
  genesisBookUrl: string;
  quoteRequests: QuoteRequest[] = [];

  constructor(genesisBookUrl = GENESIS_BOOK_URL) {
    this.genesisBookUrl = genesisBookUrl;
  }

  async search(): Promise<SearchResult> {
    return { items: [], cached: false };
  }

  async item(): Promise<never> {
    throw new Error('not used');
  }

  async quote(request: QuoteRequest): Promise<QuoteTerms> {
    this.quoteRequests.push(request);
    const cinema = cinemaFor(request, this.genesisBookUrl);
    return termsFor(request, {
      merchant: 'cinema',
      total: naira('7500.00'),
      title: `Cinema. ${cinema.film}. ${cinema.date} ${cinema.time}`,
      paymentMethod: request.paymentMethod ?? 'card',
      cinema,
    });
  }

  handsOff(terms: QuoteTerms): boolean {
    return terms.cinema?.branchId.includes(':genesis:') === true;
  }

  async startOrder(): Promise<MerchantOrderRef> {
    throw new Error('not used');
  }

  async getStatus(): Promise<null> {
    return null;
  }

  async payByCard(
    order: StoredOrder,
    _context: MerchantContext,
    vault: CardVault,
    _item?: { id: string; quantity: number },
    terms?: QuoteTerms,
    hooks?: { onTransaction?: (transactionId: string) => Promise<void> | void; cardConsent?: CardConsent; aborted?: () => boolean },
  ): Promise<CardCheckoutResult> {
    this.cardCalls += 1;
    this.lastVault = vault;
    if (terms?.cinema?.branchId.includes(':genesis:') === true) {
      const url = terms.cinema.bookUrl!;
      return { kind: 'pending', transactionId: 'handoff_genesis', approvalUrl: url, handedOff: true, merchantOrderRef: terms.cinema.perfcode ?? null, statusUrl: url, amount: order.total };
    }
    const check = await vault.merchantCheck('checkout.nomba.com');
    if (check !== 'supported') throw new CommerceError('merchant_unsupported', 'the card vault refused the cinema domain');
    const prepared = await vault.prepare(
      {
        domain: 'checkout.nomba.com',
        merchantName: 'cinema',
        countryCode: 'NG',
        pageUrl: 'https://checkout.nomba.com/pay/abc12345',
        total: order.total,
        lineItems: [{ title: order.title, quantity: 1, unitAmount: '7500.00' }],
        userRefHash: order.userRefHash,
        orderId: order.id,
        termsHash: order.termsHash,
        ...(hooks?.cardConsent === undefined ? {} : { cardConsent: hooks.cardConsent }),
      },
      order.maxSpend,
      order.id,
    );
    if (prepared.nextAction !== 'payment_ready') {
      return {
        kind: 'pending',
        transactionId: prepared.transactionId,
        approvalUrl: prepared.nextAction === 'encrypted_card_unavailable' ? null : (prepared.approvalUrl ?? null),
        ...(prepared.reason === undefined ? {} : { reason: prepared.reason }),
        ...(prepared.rail === undefined ? {} : { rail: prepared.rail }),
      };
    }
    await vault.placeholder(prepared.transactionId, order.total);
    throw new Error('the smoke must stop before filling the card');
  }

  async placeTransfer(_order: StoredOrder, _context: MerchantContext, terms: QuoteTerms) {
    this.transferCalls += 1;
    return {
      instruction: {
        kind: 'transfer' as const,
        method: 'Bank transfer',
        bank: 'Nomba MFB',
        accountName: 'Viva Cinemas',
        accountNumber: '0123456789',
        amount: terms.total,
      },
      placed: { orderNumber: 'bk_1', confirmed: false, statusUrl: 'https://checkout.nomba.com/pay/abc12345' },
    };
  }
}

class FakeKonga implements MerchantAdapter {
  readonly id = 'konga';
  readonly modes = ['handoff'] as const;
  readonly rails = ['paystack'] as const;
  readonly allowlist = ['konga.com'] as const;
  signedIn = true;
  orders = 0;

  async search(): Promise<SearchResult> {
    return { items: [], cached: false };
  }

  async item(): Promise<never> {
    throw new Error('not used');
  }

  async quote(request: QuoteRequest): Promise<QuoteTerms> {
    return termsFor(request, { merchant: 'konga', total: naira('12500.00'), title: 'Qasa High Power Blender', paymentMethod: 'merchant_checkout' });
  }

  async startOrder(_request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    this.orders += 1;
    if (!this.signedIn) {
      throw new CommerceError('approval_required', 'Konga keeps a cart only for a signed-in account; the person signs in and links that session', {
        login_required: true,
        needs: 'signin',
        merchant: 'konga',
      });
    }
    return { merchantOrderId: 'cart_abc', url: 'https://www.konga.com/cart' };
  }

  async getStatus(): Promise<null> {
    return null;
  }
}

const SMOKE_CONFIG: SmokeConfig = {
  userRef: 'smoke-user',
  crossmintUrl: 'https://www.naturallife.com/products/latte-mug-woodland-critters',
  vivaBranchIds: ['cinema:viva:ikeja'],
  genesisBranchId: 'cinema:genesis:lekki-purple',
  kongaItemId: 'konga:itel-micro-usb-cable-1-m-icd-m20-5899176',
};

const VIVA_SHOWTIME: VivaShowtime = {
  id: 'st_1',
  cinemaId: 'viv-27fd41dc',
  cinema: 'Viva Ikeja',
  film: VIVA_SHOWING.film,
  startTime: VIVA_SHOWING.startTime!,
  tickets: [{ id: 't1', ticketId: 'tk1', ticketName: 'Regular', shortName: 'Reg', price: 7500, ticketPackage: null }],
};

function smokeDeps(store: Store, registry: AdapterRegistry, overrides: Partial<CheckoutsSmokeDeps> & { config?: SmokeConfig } = {}): CheckoutsSmokeDeps {
  return {
    registry,
    store,
    userSalt,
    approvalSecret,
    vault: new FakeVault('crossmint'),
    provider: {} as BrowserProvider,
    config: SMOKE_CONFIG,
    now: () => NOW,
    vivaWeek: async () => [VIVA_SHOWING],
    vivaShowtime: async () => VIVA_SHOWTIME,
    genesisWeek: async () => [GENESIS_SHOWING],
    genesisQuote: async () => ({ tickets: [{ name: 'Regular', naira: '7500.00', code: 'REG' }], perfcode: '998877', bookUrl: GENESIS_BOOK_URL }),
    fetch: async () => new Response('<html>genesis</html>', { status: 200 }),
    ...overrides,
  };
}

async function linkCard(store: Store, userRef = 'smoke-user'): Promise<string> {
  const hash = store.userRefHash(userRef, userSalt);
  await store.linkCrossmintCard({ userRefHash: hash, paymentMethodId: 'pm_1' });
  return hash;
}

describe('the daily must-pass checkout smoke', () => {
  let directory = '';
  let store: Store;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-smoke-'));
    store = new Store(path.join(directory, 'smoke.db'));
  });

  after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('runs flows 1–5 up to just before any charge and stops each one safely', async () => {
    const hash = await linkCard(store);
    const vault = new FakeVault('crossmint');
    const crossmint = new FakeCrossmint(vault);
    const cinema = new FakeCinema();
    const konga = new FakeKonga();
    const registry = new AdapterRegistry();
    registry.register(crossmint);
    registry.register(cinema);
    registry.register(konga);

    const report = await runCheckoutsSmoke(smokeDeps(store, registry, { vault }));

    assert.equal(report.ok, true, formatSmokeReport(report));
    assert.deepEqual(report.flows.map((flow) => flow.flow), ['crossmint_card', 'viva_card', 'genesis_handoff', 'konga_handoff', 'viva_transfer']);
    assert.deepEqual(report.flows.map((flow) => flow.status), ['ok', 'ok', 'ok', 'ok', 'ok']);

    // Flow 1: the consent covers this order, its terms and its exact total, and
    // the abort guard was present and true.
    assert.equal(crossmint.quotes, 1);
    assert.equal(crossmint.orders, 1);
    assert.equal(crossmint.abortSeen, true);
    assert.equal(crossmint.consentVerdict?.ok, true, crossmint.consentVerdict?.ok === false ? crossmint.consentVerdict.reason : 'no consent');
    assert.equal(crossmint.lastRequest?.userRefHash, hash);
    assert.equal(crossmint.lastRequest?.approvedTotal?.units, crossmint.lastRequest?.terms.total.units);
    assert.match(report.flows[0]!.detail, /no second verification/);

    // Flow 2: the real vault prepared the card under the order's signed consent,
    // and the run stopped at the sentinel before the card was filled.
    assert.equal(cinema.cardCalls, 2, 'one Viva card booking and one Genesis handoff');
    assert.equal(vault.prepares, 1);
    assert.equal(vault.placeholders, 0);
    assert.ok(vault.lastPurchase?.cardConsent !== undefined);
    const cardConsent = vault.lastPurchase!.cardConsent;
    const cardVerdict = verifyCardConsent({
      secret: approvalSecret,
      consent: cardConsent,
      expected: {
        total: naira('7500.00'),
        orderId: vault.lastPurchase!.orderId ?? '',
        termsHash: vault.lastPurchase!.termsHash ?? '',
        userRefHash: hash,
        now: NOW,
      },
    });
    assert.equal(cardVerdict.ok, true, cardVerdict.ok === false ? cardVerdict.reason : 'no consent');
    assert.match(report.flows[1]!.detail, /prepared the card on the encrypted-card rail/);
    assert.match(report.flows[1]!.detail, /stopped before filling or submitting/);

    // Flow 3: Genesis's own page, no vault call, right host and performance code.
    assert.match(report.flows[2]!.detail, /no passkey and no vault call/);
    assert.match(report.flows[2]!.detail, /genesiscinemas\.com/);
    assert.match(report.flows[2]!.detail, /Moana 2 2027-01-02 14:30/);

    // Flow 4: the cart was filled and its link handed back.
    assert.equal(konga.orders, 1);
    assert.match(report.flows[3]!.detail, /https:\/\/www\.konga\.com\/cart/);

    // Flow 5: the bank details and the page the worker watches.
    assert.equal(cinema.transferCalls, 1);
    assert.match(report.flows[4]!.detail, /Nomba MFB/);
    assert.match(report.flows[4]!.detail, /\*\*\*\*\*\*6789/);
    assert.match(report.flows[4]!.detail, /worker watches/);
  });

  it('fails flow 1 when the vault wants a second verification, and still runs the rest', async () => {
    await linkCard(store);
    const vault = new FakeVault('crossmint');
    const crossmint = new FakeCrossmint(vault, async () => {
      throw new CommerceError('approval_required', 'The passkey already approved this order. The saved card’s network allowance is still waiting on the card network.', {
        order_intent_id: 'oi_1',
        next_action: 'card_allowance_pending',
        verification_kind: 'card_allowance',
      });
    });
    const registry = new AdapterRegistry();
    registry.register(crossmint);
    registry.register(new FakeCinema());
    registry.register(new FakeKonga());

    const report = await runCheckoutsSmoke(smokeDeps(store, registry, { vault }));

    assert.equal(report.ok, false);
    assert.equal(report.flows[0]!.status, 'failed');
    assert.match(report.flows[0]!.detail, /card_allowance_pending/);
    assert.match(report.flows[0]!.detail, /did not accept the order's signed consent/);
    assert.deepEqual(report.flows.slice(1).map((flow) => flow.status), ['ok', 'ok', 'ok', 'ok']);
  });

  it('passes flow 2 with the reason when the vault cannot fill the card, and fails a second approval', async () => {
    const reason = 'the encrypted-card key is not configured on this deployment, so the vault card cannot be filled';
    const fallbackVault = new FakeVault('sapiom', { transactionId: 'oi_2', nextAction: 'encrypted_card_unavailable', reason, rail: 'encrypted-card' });
    const registry = new AdapterRegistry();
    registry.register(new FakeCinema());
    const report = await runCheckoutsSmoke(smokeDeps(store, registry, { vault: fallbackVault, provider: {} as BrowserProvider }));
    const card = report.flows.find((flow) => flow.flow === 'viva_card');
    assert.equal(card?.status, 'ok', formatSmokeReport(report));
    assert.match(card?.detail ?? '', /did not fill the card and said why/);
    assert.match(card?.detail ?? '', /encrypted-card key is not configured/);
    assert.match(card?.detail ?? '', /no second approval was asked/);
    assert.equal(report.flows.find((flow) => flow.flow === 'crossmint_card')?.status, 'skipped');
    assert.equal(report.flows.find((flow) => flow.flow === 'konga_handoff')?.status, 'skipped');
    assert.equal(report.ok, true);

    const approvalVault = new FakeVault('sapiom', { transactionId: 'oi_3', nextAction: 'verification_required', approvalUrl: 'https://www.crossmint.com/verify?intent=oi_3' });
    const second = await runCheckoutsSmoke(smokeDeps(store, registry, { vault: approvalVault }));
    const failedCard = second.flows.find((flow) => flow.flow === 'viva_card');
    assert.equal(failedCard?.status, 'failed');
    assert.match(failedCard?.detail ?? '', /asked for a second approval \(verification_required\)/);
  });

  it('skips the Konga flow when the session is signed out and still reports the rest', async () => {
    await linkCard(store);
    const konga = new FakeKonga();
    konga.signedIn = false;
    const registry = new AdapterRegistry();
    registry.register(new FakeCrossmint(new FakeVault('crossmint')));
    registry.register(new FakeCinema());
    registry.register(konga);

    const report = await runCheckoutsSmoke(smokeDeps(store, registry));

    assert.equal(report.ok, true, formatSmokeReport(report));
    const flow = report.flows.find((entry) => entry.flow === 'konga_handoff');
    assert.equal(flow?.status, 'skipped');
    assert.match(flow?.detail ?? '', /not signed in/);
    assert.match(flow?.detail ?? '', /sign-in link/);
    assert.deepEqual(report.flows.filter((entry) => entry.flow !== 'konga_handoff').map((entry) => entry.status), ['ok', 'ok', 'ok', 'ok']);
  });

  it('fails the Genesis flow when the booking page is not on Genesis hosts', async () => {
    await linkCard(store);
    const registry = new AdapterRegistry();
    registry.register(new FakeCinema('https://evil.example/booknow/998877'));

    const report = await runCheckoutsSmoke(smokeDeps(store, registry));

    const flow = report.flows.find((entry) => entry.flow === 'genesis_handoff');
    assert.equal(flow?.status, 'failed');
    assert.match(flow?.detail ?? '', /not https on Genesis's own hosts/);
  });

  it('answers a store checkout question from its own options and reads a preparing run again', async () => {
    await linkCard(store);
    const answersSeen: Array<Record<string, string> | undefined> = [];
    const runIds: Array<string | undefined> = [];
    let calls = 0;
    const crossmint = new FakeCrossmint(new FakeVault('crossmint'), undefined, async (request) => {
      calls += 1;
      answersSeen.push(request.answers as Record<string, string> | undefined);
      runIds.push(request.runId);
      if (calls === 1) {
        throw new CommerceError('invalid_input', 'the store\'s checkout asks for Color: quote again with answers { "color": "..." }', {
          run_id: 'run_1',
          missing: ['color'],
          fields: [{
            key: 'color',
            label: 'Color',
            required: true,
            kind: 'choice',
            selection: 'one',
            options: [{ value: 'Woodland Critters', label: 'Woodland Critters' }, { value: 'Rainbow', label: 'Rainbow' }],
          }],
        });
      }
      if (calls === 2) {
        throw new CommerceError('store_unavailable', 'the checkout is still preparing; quote the same item and delivery again to keep reading it', {
          run_id: 'run_1',
          pending: true,
          status: 'running',
        });
      }
      return termsFor(request, { merchant: 'crossmint', total: dollars('18.78'), title: 'Latte Mug - Woodland Critters', paymentMethod: 'vaulted_card' });
    });
    const registry = new AdapterRegistry();
    registry.register(crossmint);
    registry.register(new FakeCinema());
    registry.register(new FakeKonga());

    const report = await runCheckoutsSmoke(smokeDeps(store, registry));

    const flow = report.flows.find((entry) => entry.flow === 'crossmint_card');
    assert.equal(flow?.status, 'ok', formatSmokeReport(report));
    assert.match(flow?.detail ?? '', /answered the store's questions: color/);
    assert.match(flow?.detail ?? '', /18\.78 USD/);
    assert.deepEqual(answersSeen[1], { color: 'Woodland Critters' });
    assert.equal(runIds[1], 'run_1');
    assert.equal(runIds[2], 'run_1');
    assert.equal(report.ok, true);
  });

  it('picks a Viva branch whose ticket is a single ticket, not a package that asks which type', async () => {
    await linkCard(store);
    const ikejaShowing: VivaShowing = { ...VIVA_SHOWING, tickets: [{ name: 'Popcorn blockbouster', naira: 14000 }], showtimeId: 'st_pkg' };
    const otaSlot = { date: '2027-01-01', time: '15:25' };
    const otaShowing: VivaShowing = {
      branchId: 'cinema:viva:ota',
      film: 'Bestie',
      when: lagosLabel(otaSlot.date, otaSlot.time),
      screen: 'Screen 1',
      tickets: [{ name: 'BLUCK BUSTER MOVIE', naira: 6000 }],
      showtimeId: 'st_single',
      startTime: '2027-01-01T14:25:00Z',
    };
    const showtimes: Record<string, VivaShowtime> = {
      st_pkg: {
        id: 'st_pkg',
        cinemaId: 'viv-27fd41dc',
        cinema: 'Viva Ikeja',
        film: ikejaShowing.film,
        startTime: ikejaShowing.startTime!,
        tickets: [{
          id: 't1',
          ticketId: 'tk1',
          ticketName: 'Popcorn blockbouster',
          shortName: 'Popcorn blockbouster',
          price: 14000,
          ticketPackage: { items: [], itemParents: [{ id: 'parent_1' }], tickets: [] },
        }],
      },
      st_single: {
        id: 'st_single',
        cinemaId: 'viv-f55b99bf',
        cinema: 'Viva Ota',
        film: otaShowing.film,
        startTime: otaShowing.startTime!,
        tickets: [{ id: 't2', ticketId: 'tk2', ticketName: 'BLUCK BUSTER MOVIE', shortName: 'BTK MOVIE', price: 6000, ticketPackage: null }],
      },
    };
    const cinema = new FakeCinema();
    const registry = new AdapterRegistry();
    registry.register(cinema);

    const report = await runCheckoutsSmoke(smokeDeps(store, registry, {
      config: { ...SMOKE_CONFIG, vivaBranchIds: ['cinema:viva:ikeja', 'cinema:viva:ota'] },
      vivaWeek: async (branchId) => (branchId === 'cinema:viva:ota' ? [otaShowing] : [ikejaShowing]),
      vivaShowtime: async (id) => showtimes[id] ?? null,
    }));

    assert.equal(report.ok, true, formatSmokeReport(report));
    const vivaQuotes = cinema.quoteRequests.filter((request) => request.itemId.startsWith('cinema:viva:'));
    assert.ok(vivaQuotes.length >= 2, 'the card and transfer flows both quoted');
    assert.ok(vivaQuotes.every((request) => request.itemId === 'cinema:viva:ota'));
    assert.ok(vivaQuotes.every((request) => request.showing?.ticketType === 'BLUCK BUSTER MOVIE'));
    assert.match(report.flows.find((flow) => flow.flow === 'viva_card')?.detail ?? '', /Bestie 2027-01-01 15:25/);
  });

  it('skips the flows that need a person when no Crossmint card is saved', async () => {
    const emptyDir = await mkdtemp(path.join(tmpdir(), 'commerce-smoke-empty-'));
    const empty = new Store(path.join(emptyDir, 'smoke.db'));
    try {
      const registry = new AdapterRegistry();
      registry.register(new FakeCrossmint(new FakeVault('crossmint')));
      registry.register(new FakeCinema());
      registry.register(new FakeKonga());
      const report = await runCheckoutsSmoke(smokeDeps(empty, registry, { config: { ...SMOKE_CONFIG, userRef: undefined } }));
      assert.equal(report.ok, true, formatSmokeReport(report));
      assert.equal(report.flows.find((flow) => flow.flow === 'crossmint_card')?.status, 'skipped');
      assert.equal(report.flows.find((flow) => flow.flow === 'viva_card')?.status, 'skipped');
      assert.equal(report.flows.find((flow) => flow.flow === 'konga_handoff')?.status, 'skipped');
      assert.equal(report.flows.find((flow) => flow.flow === 'genesis_handoff')?.status, 'ok');
      assert.equal(report.flows.find((flow) => flow.flow === 'viva_transfer')?.status, 'ok');
    } finally {
      await empty.close();
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('the smoke against the real cinema adapter', () => {
  let directory = '';
  let store: Store;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-smoke-cinema-'));
    store = new Store(path.join(directory, 'smoke.db'));
  });

  after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('opens the booking and stops before the card is filled, and hands Genesis its own page', async () => {
    const opened: string[] = [];
    const audits: string[] = [];
    const fakeRun = {
      open: async (url: string) => {
        opened.push(url);
      },
      audit: async (action: string) => {
        audits.push(action);
      },
      page: {
        url: () => 'https://checkout.nomba.com/pay/abc12345',
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        getByRole: () => ({ first: () => ({ count: async () => 1, click: async () => undefined }) }),
        getByText: () => ({ first: () => ({ click: async () => undefined }) }),
        locator: () => ({ first: () => ({ waitFor: async () => undefined, count: async () => 1 }) }),
      },
    } as unknown as Run;
    const provider = {
      run: async <T>(_context: RunContext, work: (run: Run) => Promise<T>): Promise<T> => work(fakeRun),
    } as unknown as BrowserProvider;
    const showtime: VivaShowtime = {
      id: 'st_1',
      cinemaId: 'viv-27fd41dc',
      cinema: 'Viva Ikeja',
      film: VIVA_SHOWING.film,
      startTime: VIVA_SHOWING.startTime!,
      tickets: [{ id: 't1', ticketId: 'tk1', ticketName: 'Regular', shortName: 'Reg', price: 7500, ticketPackage: null }],
    };
    const transfers: NombaTransferDetails[] = [];
    const cinema = new CinemaAdapter({
      provider,
      week: async () => [VIVA_SHOWING],
      genesis: async () => [GENESIS_SHOWING],
      genesisQuote: async () => ({ tickets: [{ name: 'Regular', naira: '7500.00', code: 'REG' }], perfcode: '998877', bookUrl: GENESIS_BOOK_URL }),
      showtime: async () => showtime,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
      transfer: async (paymentUrl: string) => {
        assert.equal(paymentUrl, 'https://checkout.nomba.com/pay/abc12345');
        const details: NombaTransferDetails = {
          bank: 'Nomba MFB',
          accountName: 'Viva Cinemas',
          accountNumber: '0123456789',
          amount: '7500.00',
          currency: 'NGN',
          reference: 'ref_1',
          businessName: 'Viva Cinemas',
        };
        transfers.push(details);
        return details;
      },
    });
    const vault = new FakeVault('sapiom');
    const registry = new AdapterRegistry();
    registry.register(cinema);
    const report = await runCheckoutsSmoke(smokeDeps(store, registry, {
      vault,
      provider,
      config: { ...SMOKE_CONFIG, userRef: 'smoke-user' },
    }));

    assert.equal(report.ok, true, formatSmokeReport(report));
    assert.equal(report.flows.find((flow) => flow.flow === 'viva_card')?.status, 'ok');
    assert.equal(report.flows.find((flow) => flow.flow === 'genesis_handoff')?.status, 'ok');
    assert.equal(report.flows.find((flow) => flow.flow === 'viva_transfer')?.status, 'ok');
    assert.deepEqual(opened, ['https://checkout.nomba.com/pay/abc12345']);
    assert.equal(vault.prepares, 1);
    assert.equal(vault.placeholders, 0);
    assert.equal(transfers.length, 1);
    assert.ok(audits.includes('card_handoff') === false, 'the run stops before any handoff audit');
    assert.match(report.flows.find((flow) => flow.flow === 'viva_card')?.detail ?? '', /encrypted-card|issued-card|sapiom/);
  });
});

describe('the worker runs the daily smoke once a day', () => {
  let directory = '';
  let store: Store;

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-smoke-worker-'));
    store = new Store(path.join(directory, 'smoke.db'));
  });

  after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('runs when due, keeps the last run, and does not run again before the day passes', async () => {
    await linkCard(store);
    const registry = new AdapterRegistry();
    registry.register(new FakeCrossmint(new FakeVault('crossmint')));
    registry.register(new FakeCinema());
    registry.register(new FakeKonga());
    let clock = NOW;
    const reports: CheckoutsSmokeReport[] = [];
    const worker = new Worker({
      store,
      registry,
      userSalt,
      now: () => clock,
      smoke: {
        deps: smokeDeps(store, registry, { now: () => clock }),
        intervalMs: 24 * 60 * 60_000,
        onReport: (report) => reports.push(report),
      },
    });

    const first = await worker.runSmokeIfDue();
    assert.notEqual(first, null);
    assert.equal(first?.ok, true);
    assert.equal(reports.length, 1);
    const saved = await store.checkoutsSmoke();
    assert.equal(saved?.at, NOW);
    assert.equal((saved?.report as CheckoutsSmokeReport).ok, true);

    clock = NOW + 60 * 60_000;
    assert.equal(await worker.runSmokeIfDue(), null);
    assert.equal(reports.length, 1);

    clock = NOW + 25 * 60 * 60_000;
    const second = await worker.runSmokeIfDue();
    assert.notEqual(second, null);
    assert.equal(reports.length, 2);
    assert.equal((await store.checkoutsSmoke())?.at, clock);
  });

  it('skips a check while a run is still going', async () => {
    await linkCard(store);
    await store.rememberCheckoutsSmoke({ at: NOW - 48 * 60 * 60_000, ok: true, flows: [] }, NOW - 48 * 60 * 60_000);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const registry = new AdapterRegistry();
    const slow = new FakeCrossmint(new FakeVault('crossmint'), async () => {
      entered();
      await gate;
      throw new CommerceError('conflict', 'stopped', { lease_lost: true });
    });
    registry.register(slow);
    registry.register(new FakeCinema());
    registry.register(new FakeKonga());
    const worker = new Worker({
      store,
      registry,
      userSalt,
      now: () => NOW,
      smoke: { deps: smokeDeps(store, registry) },
    });

    const first = worker.runSmokeIfDue();
    await started;
    const second = await worker.runSmokeIfDue();
    assert.equal(second, null);
    release();
    const report = await first;
    assert.notEqual(report, null);
    assert.equal(report?.ok, true);
  });
});
