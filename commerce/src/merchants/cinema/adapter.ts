/**
 * Filmhouse, Genesis and Viva, as a guest.
 *
 * The branch is picked from the person's city. Every text field and every
 * choice — film, date, time, tickets, name, email, phone — is asked before it
 * is filled. This adapter does not invent a ticket price: the cinema's own
 * page states that, and a quote without it is refused.
 */
import type {
  CinemaBooking,
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchItem,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import type { StoredOrder } from '../../core/store.ts';
import type { Frame } from 'playwright';
import type { BrowserProvider, Run } from '../../browser/session.ts';
import type { CardCheckoutResult } from '../../payments/cardcheckout.ts';
import { payByCard as payCheckoutByCard } from '../../payments/cardcheckout.ts';
import { nombaCheckoutId, paystackCheckoutCode, paystackTransferFromText, readNombaTransfer, type NombaTransferDetails, type PaystackTransferDetails } from '../../payments/pagewatch.ts';
import type { CardVault } from '../../payments/vault.ts';
import { CommerceError } from '../../core/errors.ts';
import { hashTerms } from '../../core/ids.ts';
import { formatMoney, parseMoney, type Money } from '../../core/money.ts';
import { askFor, CINEMA_GUEST_FIELDS, CINEMA_PAY_FIELDS, SHOWING_FIELDS, type AskedField } from '../ask.ts';
import { branchById, branchesNear, type CinemaBranch } from './branches.ts';
import { filmhouseLocationId, readFilmhouseQuote, readFilmhouseWeek, type FilmhouseShow, type StatedLine } from './filmhouse.ts';
import { genesisBasketTotal, genesisCinemaId, readGenesisQuote, readGenesisWeek, type GenesisTicket } from './genesis.ts';
import {
  createVivaBooking,
  lagosLabel,
  readVivaShowtime,
  readVivaWeek,
  vivaCinemaId,
  type VivaBooking,
  type VivaShowing,
  type VivaShowtime,
} from './viva.ts';

function ticketLines(tickets: VivaShowing['tickets']): string {
  if (tickets.length === 0) return '';
  const lines = tickets.slice(0, 3).map((ticket) => `${ticket.name} ${ticket.naira.toLocaleString('en-NG')}`);
  return `. Ticket lines, not a checkout total: ${lines.join('; ')}`;
}

export interface GuestDetails {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
}

export interface ShowingChoice {
  readonly film: string;
  readonly date: string;
  readonly time: string;
  readonly tickets: number;
}

const ZERO = { currency: 'NGN' as const, units: 0 };

/** Hosts the Genesis guest steps and the Paystack page they open need. */
const GENESIS_PAY_HOSTS = ['taposapp.com', 'google.com', 'gstatic.com', 'paystack.com', 'paystack.co'];

export class CinemaAdapter implements MerchantAdapter {
  readonly id = 'cinema';
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['paystack', 'card_vault', 'bank_transfer'];
  /** The cinema's own payment page takes the card or states the account; no approval page of ours. */
  readonly selfPays = true;
  readonly allowlist = ['www.filmhouseng.com', 'filmhouseng.com', 'genesiscinemas.com', 'www.genesiscinemas.com', 'eu.internet-ticketing.com', 'web.vivacinemas.com', 'vivacinemas.com'];
  readonly #week: (branchId: string) => Promise<VivaShowing[]>;
  readonly #filmhouse: (branchId: string) => Promise<VivaShowing[]>;
  readonly #genesis: (branchId: string) => Promise<VivaShowing[]>;
  readonly #filmhouseQuote: (branchId: string, date: string) => Promise<{ shows: FilmhouseShow[]; tariffsFor: (show: FilmhouseShow) => Promise<{ tariffs: StatedLine[]; snacks: StatedLine[] }> } | null>;
  readonly #genesisQuote: (branchId: string, date: string, film: string, time: string) => Promise<{ tickets: GenesisTicket[]; perfcode: string; bookUrl: string } | null>;
  readonly #provider: BrowserProvider | null;
  /** Filmhouse is off until its bot wall is solved; tests turn it on to read its page. */
  readonly #filmhouseOn: boolean;
  readonly #showtime: (showtimeId: string) => Promise<VivaShowtime | null>;
  readonly #booking: (input: { showtime: VivaShowtime; picks: readonly { name: string; quantity: number }[]; guest: CinemaBooking['guest'] }) => Promise<VivaBooking>;
  readonly #transfer: (paymentUrl: string) => Promise<NombaTransferDetails | null>;
  readonly #now: () => number;

  constructor(options: {
    week?: (branchId: string) => Promise<VivaShowing[]>;
    filmhouse?: (branchId: string) => Promise<VivaShowing[]>;
    genesis?: (branchId: string) => Promise<VivaShowing[]>;
    filmhouseQuote?: (branchId: string, date: string) => Promise<{ shows: FilmhouseShow[]; tariffsFor: (show: FilmhouseShow) => Promise<{ tariffs: StatedLine[]; snacks: StatedLine[] }> } | null>;
    genesisQuote?: (branchId: string, date: string, film: string, time: string) => Promise<{ tickets: GenesisTicket[]; perfcode: string; bookUrl: string } | null>;
    provider?: BrowserProvider;
    filmhouseEnabled?: boolean;
    showtime?: (showtimeId: string) => Promise<VivaShowtime | null>;
    booking?: (input: { showtime: VivaShowtime; picks: readonly { name: string; quantity: number }[]; guest: CinemaBooking['guest'] }) => Promise<VivaBooking>;
    transfer?: (paymentUrl: string) => Promise<NombaTransferDetails | null>;
    now?: () => number;
  } = {}) {
    this.#week = options.week ?? readVivaWeek;
    this.#filmhouse = options.filmhouse ?? readFilmhouseWeek;
    this.#genesis = options.genesis ?? readGenesisWeek;
    this.#filmhouseQuote = options.filmhouseQuote ?? readFilmhouseQuote;
    this.#genesisQuote = options.genesisQuote ?? readGenesisQuote;
    this.#provider = options.provider ?? null;
    this.#filmhouseOn = options.filmhouseEnabled === true;
    this.#showtime = options.showtime ?? readVivaShowtime;
    this.#booking = options.booking ?? createVivaBooking;
    this.#transfer = options.transfer ?? readNombaTransfer;
    this.#now = options.now ?? Date.now;
  }

  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const place = (context.city || input.address || '').trim();
    if (place === '') {
      throw askFor(
        [{ field: 'city', ask: 'Ask which city they are in. Do not assume Lagos.' }],
        'a cinema is picked from their city, and none was given',
      );
    }
    const branches = branchesNear(place);
    if (branches.length === 0) {
      throw new CommerceError('not_found', `no Genesis or Viva cinema is listed for ${place}`, {
        ask: 'Tell them that city is not in the cinema list, and ask which city to try.',
      });
    }
    const schedule = await this.#schedule(branches);
    if (schedule.items.length > 0) {
      const unread = schedule.unread;
      return {
        items: schedule.items.slice(0, Math.max(input.limit, 20)),
        cached: false,
        note: unread.length > 0
          ? `State these films, times and any ticket lines the schedule stated. They may be for a day or for the week. They are not a checkout total. ${unread.join(', ')} had no schedule read, so do not invent their films or times. Do not send a cinema link.`
          : 'State these films, times and any ticket lines the schedule stated. They may be for a day or for the week. Do not add a film or a time that is not listed. Do not send a cinema link.',
      };
    }
    const items = branches.slice(0, input.limit).map((branch) => ({
      id: branch.id,
      merchant: this.id,
      title: branch.name + '. This week\'s times were not read. Ask which film, date, time, ticket type and snack. This is not a ticket price.',
      price: ZERO,
      image: '',
      url: '',
    }));
    return {
      items,
      cached: false,
      note: 'No schedule was read for this city. These are cinemas, not films and not times. Ask which one, then the film, date, time, ticket type and snack. Do not invent a showing, and do not send a cinema link.',
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const branch = this.#branch(id);
    return {
      id: branch.id,
      merchant: this.id,
      title: branch.name,
      price: ZERO,
      image: '',
      url: branch.url,
      variants: [],
      addOns: [],
    };
  }

  async quote(request: QuoteRequest, _context: MerchantContext): Promise<QuoteTerms> {
    const branch = this.#branch(request.itemId);
    const showing = this.#showing(request.showing, branch.name);
    if (filmhouseLocationId(branch.id)) return this.#filmhouseTerms(request, branch, showing);
    if (genesisCinemaId(branch.id)) return this.#genesisTerms(request, branch, showing);
    const week = await this.#week(branch.id).catch(() => []);
    const wanted = lagosLabel(showing.date, showing.time);
    const matched = wanted === '' ? undefined : week.find((row) => sameFilm(row.film, showing.film) && row.when === wanted);
    const catalog = (matched?.tickets ?? []).map((line) => ({ keys: [line.name], naira: `${line.naira}.00`, label: line.name }));
    if (catalog.length === 0) {
      return this.#unpriced(branch, showing, `${branch.name} has not stated a ticket price for that showing yet. Do not invent one, and do not say the store was silent.`);
    }
    const tickets = this.#ticketPicks(request, branch, showing, catalog);
    const food = this.#vivaSnacks(request, branch, showing, matched);
    return this.#priced(request, branch, showing, tickets, food, '', { showtimeId: matched?.showtimeId });
  }

  /**
   * Create the booking at the cinema and hand back the payment page it opened.
   * The booking is not paid yet: the card or the transfer happens on that page.
   */
  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    const booking = request.terms.cinema;
    if (!booking) throw this.#notBooked();
    const created = await this.#book(booking);
    return { merchantOrderId: created.bookingId, ...(created.paymentUrl === null ? {} : { url: created.paymentUrl }) };
  }

  /**
   * Pay the cinema's own payment page with the card in the vault. The booking is
   * created first, then the card is filled into the page the cinema opened.
   */
  async payByCard(
    order: StoredOrder,
    context: MerchantContext,
    vault: CardVault,
    _item?: { id: string; quantity: number },
    terms?: QuoteTerms,
  ): Promise<CardCheckoutResult> {
    const provider = this.#provider;
    if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to pay a cinema with');
    const booking = terms?.cinema;
    if (!booking) throw new CommerceError('merchant_unsupported', 'the cinema quote is gone; quote the showing again');
    if (genesisCinemaId(booking.branchId)) return this.#genesisCard(order, context, vault, booking, provider);
    // A booking already made for this order keeps its own payment page: a retry
    // fills the card into that same page rather than opening a second booking.
    const existing = order.merchantOrderRef !== null && order.statusUrl !== null && nombaCheckoutId(order.statusUrl) !== null
      ? { bookingId: order.merchantOrderRef, paymentUrl: order.statusUrl }
      : null;
    const created = existing ?? await this.#book(booking);
    const paymentUrl = created.paymentUrl;
    if (paymentUrl === null || nombaCheckoutId(paymentUrl) === null) {
      throw new CommerceError('merchant_unsupported', 'the cinema did not open a payment page for this booking', {
        merchant_order_ref: created.bookingId,
        ...(paymentUrl === null ? {} : { status_url: paymentUrl }),
      });
    }
    const ref = { merchantOrderRef: created.bookingId, statusUrl: paymentUrl };
    return provider.run(
      {
        userId: context.userId,
        city: context.city,
        device: context.device,
        allowlist: [...this.allowlist, 'nomba.com', 'usenomba.com'],
      },
      async (run): Promise<CardCheckoutResult> => {
        await run.open(paymentUrl);
        await run.page.waitForLoadState('domcontentloaded').catch(() => undefined);
        await run.page.waitForTimeout(2_500);
        // The checkout opens on the transfer tab; the card form is behind its own tab.
        const cardTab = run.page.getByRole('button', { name: /^card$/i }).first();
        if ((await cardTab.count().catch(() => 0)) > 0) await cardTab.click({ timeout: 5_000 }).catch(() => undefined);
        else await run.page.getByText(/^card$/i).first().click({ timeout: 5_000 }).catch(() => undefined);
        await run.page.locator('#cardNumberField').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
        const result = await payCheckoutByCard({
          run,
          vault,
          order,
          domain: new URL(paymentUrl).hostname,
          submit: async () => {
            const pay = run.page.getByRole('button', { name: /^pay\b/i }).first();
            if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 10_000 }).catch(() => undefined);
            await run.page.waitForTimeout(4_000);
          },
        });
        return { ...result, ...ref };
      },
    );
  }

  /**
   * Genesis takes the guest through its own booking steps and opens Paystack for
   * the card. A retry on the same order reopens that same Paystack page rather
   * than booking a second time.
   */
  async #genesisCard(
    order: StoredOrder,
    context: MerchantContext,
    vault: CardVault,
    booking: CinemaBooking,
    provider: BrowserProvider,
  ): Promise<CardCheckoutResult> {
    return provider.run(
      { userId: context.userId, city: context.city, device: context.device, allowlist: [...this.allowlist, ...GENESIS_PAY_HOSTS] },
      async (run): Promise<CardCheckoutResult> => {
        const existing = paystackCheckoutCode(order.statusUrl);
        if (existing !== null && order.statusUrl !== null) {
          await run.open(order.statusUrl);
          const paystack = run.page.frames().find((row) => /paystack\.(com|co)/i.test(row.url())) ?? run.page.mainFrame();
          const page = await this.#paystackPage(paystack);
          return this.#paystackCard(run, paystack, page, order, order.total, vault);
        }
        const basket = await this.#genesisBasket(run, booking, order);
        const paystack = await this.#genesisPaystack(run, basket.frame);
        const page = await this.#paystackPage(paystack);
        return this.#paystackCard(run, paystack, page, order, basket.total, vault);
      },
    );
  }

  async #paystackCard(
    run: Run,
    paystack: Frame,
    page: { readonly url: string; readonly code: string | null },
    order: StoredOrder,
    total: Money,
    vault: CardVault,
  ): Promise<CardCheckoutResult> {
    const ref = { merchantOrderRef: page.code, statusUrl: page.url, amount: total };
    // Paystack's checkout opens on the card tab; the card fields are on it.
    const cardTab = paystack.getByText(/^(card|pay with card|debit\/credit card)$/i).first();
    if ((await cardTab.count().catch(() => 0)) > 0) await cardTab.click({ timeout: 5_000 }).catch(() => undefined);
    await paystack.locator('input[autocomplete="cc-number"], input[name="cardnumber"], input[name="card-number"]').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
    const result = await payCheckoutByCard({
      run,
      vault,
      order: { ...order, total },
      domain: new URL(page.url).hostname,
      submit: async () => {
        const pay = paystack.getByRole('button', { name: /^pay\b|pay now|make payment/i }).first();
        if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 10_000 }).catch(() => undefined);
        await run.page.waitForTimeout(4_000);
      },
    });
    return { ...result, ...ref };
  }

  /**
   * Create the booking and read the bank account the cinema's payment page states
   * for a transfer. Nothing is paid here: the person sends the money themselves.
   */
  async placeTransfer(
    order: StoredOrder,
    context: MerchantContext,
    terms: QuoteTerms,
  ): Promise<{
    readonly instruction: {
      readonly kind: 'transfer';
      readonly method: string;
      readonly bank: string;
      readonly accountName: string;
      readonly accountNumber: string;
      readonly amount: Money;
      readonly reference?: string;
    };
    readonly placed: { readonly orderNumber: string | null; readonly confirmed: boolean; readonly statusUrl: string | null };
  }> {
    const booking = terms.cinema;
    if (!booking) throw new CommerceError('merchant_unsupported', 'the cinema quote is gone; quote the showing again');
    if (genesisCinemaId(booking.branchId)) return this.#genesisTransfer(order, context, booking);
    // A booking already made for this order keeps its own payment page: the
    // account is read from that same page rather than opening a second booking.
    const existing = order.merchantOrderRef !== null && order.statusUrl !== null && nombaCheckoutId(order.statusUrl) !== null
      ? { bookingId: order.merchantOrderRef, paymentUrl: order.statusUrl }
      : await this.#book(booking);
    const paymentUrl = existing.paymentUrl;
    if (paymentUrl === null || nombaCheckoutId(paymentUrl) === null) {
      throw new CommerceError('merchant_unsupported', 'the cinema did not open a payment page for this booking', {
        merchant_order_ref: existing.bookingId,
        ...(paymentUrl === null ? {} : { status_url: paymentUrl }),
      });
    }
    const details = await this.#transfer(paymentUrl).catch(() => null);
    if (details === null) {
      throw new CommerceError('store_unavailable', 'the cinema payment page did not state its bank account just now; the booking is made and the account can be read again', {
        merchant_order_ref: existing.bookingId,
        status_url: paymentUrl,
      });
    }
    return {
      instruction: {
        kind: 'transfer',
        method: 'Bank transfer',
        bank: details.bank,
        accountName: details.accountName,
        accountNumber: details.accountNumber,
        amount: parseMoney(details.amount, 'NGN'),
        ...(details.reference === '' ? {} : { reference: details.reference }),
      },
      placed: { orderNumber: existing.bookingId, confirmed: false, statusUrl: paymentUrl },
    };
  }

  /** Genesis's guest steps, then the account Paystack states for a transfer. */
  async #genesisTransfer(
    order: StoredOrder,
    context: MerchantContext,
    booking: CinemaBooking,
  ): Promise<{
    readonly instruction: {
      readonly kind: 'transfer';
      readonly method: string;
      readonly bank: string;
      readonly accountName: string;
      readonly accountNumber: string;
      readonly amount: Money;
      readonly reference?: string;
    };
    readonly placed: { readonly orderNumber: string | null; readonly confirmed: boolean; readonly statusUrl: string | null };
  }> {
    const provider = this.#provider;
    if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to read the cinema payment page with');
    return provider.run(
      { userId: context.userId, city: context.city, device: context.device, allowlist: [...this.allowlist, ...GENESIS_PAY_HOSTS] },
      async (run) => {
        const existing = paystackCheckoutCode(order.statusUrl);
        let paystack: Frame;
        if (existing !== null && order.statusUrl !== null) {
          await run.open(order.statusUrl);
          paystack = run.page.frames().find((row) => /paystack\.(com|co)/i.test(row.url())) ?? run.page.mainFrame();
        } else {
          const basket = await this.#genesisBasket(run, booking, order);
          paystack = await this.#genesisPaystack(run, basket.frame);
        }
        const page = await this.#paystackPage(paystack);
        const details = await this.#paystackTransfer(paystack);
        if (details === null) {
          throw new CommerceError('store_unavailable', 'the Paystack page did not state its bank account just now; nothing was paid', {
            merchant_order_ref: page.code,
            status_url: page.url,
          });
        }
        return {
          instruction: {
            kind: 'transfer' as const,
            method: 'Bank transfer',
            bank: details.bank,
            accountName: details.accountName,
            accountNumber: details.accountNumber,
            amount: parseMoney(details.amount, 'NGN'),
            ...(details.reference === '' ? {} : { reference: details.reference }),
          },
          placed: { orderNumber: page.code, confirmed: false, statusUrl: page.url },
        };
      },
    );
  }

  /** Drive Genesis's guest booking to its review basket and read the total it states. */
  async #genesisBasket(run: Run, booking: CinemaBooking, order: StoredOrder): Promise<{ frame: Frame; total: Money }> {
    if (!booking.bookUrl) {
      throw new CommerceError('merchant_unsupported', 'the Genesis booking page is gone; quote the showing again');
    }
    await run.open(booking.bookUrl);
    const tickets = await this.#genesisFrame(run, 'actual_book');
    await tickets.locator('#post-book-form-button2').waitFor({ state: 'visible', timeout: 30_000 });
    const missing = await tickets.evaluate((picks) => {
      const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const data = (window as unknown as { ticket_data?: Array<{ uniqid?: string; description?: string }> }).ticket_data ?? [];
      const gone: string[] = [];
      for (const pick of picks) {
        const found = data.find((row) => fold(String(row.description ?? '')) === fold(pick.name));
        if (!found?.uniqid) {
          gone.push(pick.name);
          continue;
        }
        const select = document.querySelector(`#qty_${found.uniqid}`) as HTMLSelectElement | null;
        if (select) select.value = String(pick.quantity);
        const change = (window as unknown as { change_qty?: (id: string, qty: number) => void }).change_qty;
        if (typeof change === 'function') change(found.uniqid, pick.quantity);
      }
      return gone;
    }, booking.tickets.map((line) => ({ name: line.name, quantity: line.quantity })));
    if (missing.length > 0) {
      throw new CommerceError('merchant_unsupported', `Genesis no longer lists ${missing.join(', ')} for that showing; nothing was booked and nothing was paid`);
    }
    await tickets.locator('#post-book-form-button2').click({ timeout: 10_000 });
    const details = await this.#genesisFrame(run, 'enter_details');
    await details.locator('#contact-name').waitFor({ state: 'visible', timeout: 30_000 });
    await details.locator('#contact-name').fill(`${booking.guest.firstName} ${booking.guest.lastName}`.trim());
    await details.locator('#contact-phone').fill(booking.guest.phone);
    await details.locator('#contact-email').fill(booking.guest.email);
    await details.locator('#contact-email-check').fill(booking.guest.email);
    await details.evaluate(() => {
      const box = document.querySelector('#contact-tandc') as HTMLInputElement | null;
      if (box && !box.checked) box.click();
    });
    await details.locator('#details-continue-button1').click({ timeout: 10_000 });
    const basket = await this.#genesisFrame(run, 'show_basket');
    await basket.locator('#basket-continue-button1').waitFor({ state: 'visible', timeout: 30_000 });
    const text = await basket.evaluate(() => document.body?.innerText ?? '');
    const total = genesisBasketTotal(text);
    if (total === null) {
      throw new CommerceError('store_unavailable', 'the Genesis basket did not state its total just now; nothing was paid');
    }
    if (total.units > order.maxSpend.units) {
      throw new CommerceError('spend_cap', `the Genesis basket states ${formatMoney(total)}, above the ${formatMoney(order.maxSpend)} the person approved`, {
        amount: formatMoney(total),
        ceiling: formatMoney(order.maxSpend),
      });
    }
    return { frame: basket, total };
  }

  async #genesisFrame(run: Run, marker: string): Promise<Frame> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const frame = run.page.frames().find((row) => row.url().includes('internet-ticketing') && row.url().includes(marker));
      if (frame) return frame;
      await run.page.waitForTimeout(500);
    }
    throw new CommerceError('store_unavailable', 'the Genesis booking page did not reach its next step; nothing was paid');
  }

  /** Press Confirm and wait for the Paystack page Genesis opens, or its own refusal. */
  async #genesisPaystack(run: Run, basket: Frame): Promise<Frame> {
    await basket.locator('#basket-continue-button1').click({ timeout: 10_000 });
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const paystack = run.page.frames().find((row) => /paystack\.(com|co)/i.test(row.url()));
      if (paystack) return paystack;
      const refused = await basket.evaluate(() => {
        const dialog = document.querySelector('#warning-dialog') as HTMLElement | null;
        if (dialog && dialog.offsetParent !== null) {
          return (document.querySelector('#warning-dialog-message')?.textContent ?? dialog.textContent ?? '').replace(/\s+/g, ' ').trim();
        }
        const modal = Array.from(document.querySelectorAll('.bootbox-body, .modal-body, .bootbox')).find((el) => (el as HTMLElement).offsetParent !== null);
        const text = (modal?.textContent ?? '').replace(/\s+/g, ' ').trim();
        return /error|unable|problem|try again/i.test(text) ? text : '';
      }).catch(() => '');
      if (refused !== '') {
        const said = refused.slice(0, 200);
        throw new CommerceError('store_unavailable', `Genesis refused the payment step: ${said}. Nothing was paid and no seat was held.`, {
          say_this: `Genesis refused the payment step: ${said}. Nothing was paid and no seat was held.`,
        });
      }
      await run.page.waitForTimeout(500);
    }
    throw new CommerceError('store_unavailable', 'Genesis did not open its payment page; nothing was paid');
  }

  /** Wait for the Paystack page to settle and refuse a bot check it does not pass. */
  async #paystackPage(frame: Frame): Promise<{ url: string; code: string | null }> {
    await frame.waitForLoadState('domcontentloaded').catch(() => undefined);
    const challenge = /just a moment|performing security verification|verify you are human|checking your browser/i;
    let text = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      if (!challenge.test(text)) break;
      await frame.page().waitForTimeout(1_000);
    }
    if (challenge.test(text)) {
      throw new CommerceError('store_unavailable', 'Paystack stopped the payment page at its bot check; nothing was paid', {
        say_this: 'Paystack stopped the payment page at its bot check, so nothing was paid. This is not a silence.',
      });
    }
    const url = frame.url();
    return { url, code: paystackCheckoutCode(url) };
  }

  /** Read the transfer account off the Paystack page's own text. */
  async #paystackTransfer(frame: Frame): Promise<PaystackTransferDetails | null> {
    const tab = frame.getByText(/^(transfer|bank transfer|pay with transfer)$/i).first();
    if ((await tab.count().catch(() => 0)) > 0) await tab.click({ timeout: 5_000 }).catch(() => undefined);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      const parsed = paystackTransferFromText(text);
      if (parsed !== null) return parsed;
      if (attempt === 2) {
        const button = frame.getByRole('button', { name: /transfer|bank/i }).first();
        if ((await button.count().catch(() => 0)) > 0) await button.click({ timeout: 5_000 }).catch(() => undefined);
      }
      await frame.page().waitForTimeout(500);
    }
    return null;
  }

  async #book(booking: CinemaBooking): Promise<VivaBooking> {
    if (!vivaCinemaId(booking.branchId) || !booking.showtimeId) throw this.#notBooked();
    const showtime = await this.#showtime(booking.showtimeId).catch(() => null);
    if (showtime === null) {
      throw new CommerceError('store_unavailable', 'the cinema did not state that showtime just now; nothing was booked and nothing was paid');
    }
    try {
      return await this.#booking({ showtime, picks: booking.tickets, guest: booking.guest });
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      throw new CommerceError('store_unavailable', `the cinema did not create the booking: ${error instanceof Error ? error.message : 'no answer'}`);
    }
  }

  #notBooked(): CommerceError {
    return new CommerceError(
      'merchant_unsupported',
      'this cinema is not booked from here yet. The quote is the price the page stated. Nothing was paid and no seat was held.',
      {
        say_this: 'This cinema is not booked from here yet. The quote is the price the page stated. Nothing was paid and no seat was held. This is not a silence.',
      },
    );
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }

  async #schedule(branches: readonly CinemaBranch[]): Promise<{ items: SearchItem[]; unread: string[] }> {
    const items: SearchItem[] = [];
    const unread: string[] = [];
    const read = await Promise.all(branches.map(async (branch) => ({ branch, showings: await this.#readBranch(branch) })));
    for (const { branch, showings } of read) {
      if (showings === null || showings.length === 0) {
        unread.push(branch.name);
        continue;
      }
      const byFilm = new Map<string, VivaShowing[]>();
      for (const showing of showings) {
        const group = byFilm.get(showing.film) ?? [];
        group.push(showing);
        byFilm.set(showing.film, group);
      }
      for (const [film, group] of byFilm) {
        const times = group.slice(0, 8).map((showing) => showing.screen ? `${showing.when} ${showing.screen}` : showing.when);
        const extra = group.length > times.length ? `, and ${group.length - times.length} more` : '';
        const tickets = ticketLines(group[0]?.tickets ?? []);
        items.push({
          id: branch.id,
          merchant: this.id,
          title: `${branch.name}. ${film}. ${times.join(', ')}${extra}${tickets}`,
          price: ZERO,
          image: '',
          url: '',
        });
      }
    }
    return { items, unread };
  }

  async #readBranch(branch: CinemaBranch): Promise<VivaShowing[] | null> {
    const reader = vivaCinemaId(branch.id) ? this.#week : filmhouseLocationId(branch.id) ? this.#filmhouse : genesisCinemaId(branch.id) ? this.#genesis : null;
    if (!reader) return null;
    try {
      return await reader(branch.id);
    } catch {
      return null;
    }
  }

  #showing(showing: QuoteRequest['showing'], name: string): ShowingChoice & { ticketType: string; snack: string } {
    const missing = this.#missingCore(showing);
    if (missing.length > 0) throw askFor(missing, `${name} will not take a booking until they have answered`);
    return {
      film: showing!.film.trim(),
      date: showing!.date,
      time: showing!.time,
      tickets: showing!.tickets,
      ticketType: (showing!.ticketType ?? '').trim(),
      snack: (showing!.snack ?? '').trim(),
    };
  }

  async #filmhouseTerms(request: QuoteRequest, branch: CinemaBranch, showing: ShowingChoice & { ticketType: string; snack: string }): Promise<QuoteTerms> {
    const read = await this.#filmhouseQuote(branch.id, showing.date).catch(() => null);
    const show = read?.shows.find((row) => sameFilm(row.film, showing.film) && row.time === showing.time);
    if (!read || !show) {
      return this.#unpriced(branch, showing, `${branch.name} did not list ${showing.film} at ${showing.time} on ${showing.date}. Do not invent a showing or a price, and do not say the store was silent.`);
    }
    const priced = await read.tariffsFor(show);
    const tariffs = priced.tariffs;
    const snacks = priced.snacks;
    if (tariffs.length === 0) {
      return this.#unpriced(branch, showing, `${branch.name} listed that showing but stated no ticket price. Do not invent one.`);
    }
    const ticketCatalog = tariffs.map((line) => ({ keys: [line.ticketType, line.name], naira: line.naira, label: `${line.ticketType} ${line.name}` }));
    const tickets = this.#ticketPicks(request, branch, showing, ticketCatalog);
    const snackCatalog = snacks.map((line) => ({ keys: [line.name], naira: line.naira, label: line.name }));
    const food = this.#snackPicks(request, branch, showing, snackCatalog);
    return this.#priced(request, branch, showing, tickets, food, 'Filmhouse then asks how they collect the tickets, and a bot wall sits in front of card and transfer.', { showtimeId: show.showTimeId });
  }

  async #genesisTerms(request: QuoteRequest, branch: CinemaBranch, showing: ShowingChoice & { ticketType: string; snack: string }): Promise<QuoteTerms> {
    const read = await this.#genesisQuote(branch.id, showing.date, showing.film, showing.time).catch(() => null);
    if (!read) {
      return this.#unpriced(branch, showing, `${branch.name} did not list ${showing.film} at ${showing.time} on ${showing.date}. Do not invent a showing or a price, and do not say the store was silent.`);
    }
    if (read.tickets.length === 0) {
      return this.#unpriced(branch, showing, `${branch.name} listed that showing but the guest ticket step stated no naira amount. Do not invent one, and do not say the store was silent.`);
    }
    if ((request.showing?.snacks?.length ?? 0) > 0 || (showing.snack !== '' && showing.snack.toLowerCase() !== 'none')) {
      const ask = `${branch.name} did not list food on the guest ticket step. None is the answer. Do not invent a snack price.`;
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    const catalog = read.tickets.map((line) => ({ keys: [line.name], naira: line.naira, label: line.name }));
    const tickets = this.#ticketPicks(request, branch, showing, catalog, 'Continue as guest. Do not send a cinema link.');
    return this.#priced(
      request,
      branch,
      showing,
      tickets,
      [],
      'Continue as guest. They accept the cinema terms on that step. The review basket states the final total before Paystack, for card or transfer. After a transfer, when they say they have sent the money, press I\'ve sent the money and watch until Paystack confirms or fails, then tell them which.',
      { perfcode: read.perfcode, bookUrl: read.bookUrl },
    );
  }

  #unpriced(branch: CinemaBranch, showing: ShowingChoice, say: string): never {
    throw new CommerceError('store_unavailable', `${branch.name} has not stated a ticket price yet`, {
      needs: 'price',
      say_this: say,
      ask: say,
      film: showing.film,
      date: showing.date,
      time: showing.time,
      tickets: showing.tickets,
    });
  }

  #ticketPicks(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    catalog: readonly CatalogLine[],
    note = '',
  ): PricedPick[] {
    const listed = catalog.map((line) => `${line.label} ${line.naira}`);
    const picks = ticketCounts(request.showing, showing.tickets, catalog);
    if (!picks) {
      const ask = `${branch.name} listed ${listed.join('; ')}. Ask which of those, and how many of each. One type is fine. The quantities must add up to ${showing.tickets}. Do not invent a type such as Adult. ${note}`.trim();
      throw askFor([{ field: SHOWING_FIELDS[4]!.field, ask }], ask);
    }
    const counted = picks.reduce((sum, line) => sum + line.quantity, 0);
    if (counted !== showing.tickets) {
      const ask = `They asked for ${showing.tickets} tickets, but the types add up to ${counted}. Ask again, with a quantity for each type, from ${listed.join('; ')}.`;
      throw askFor([{ field: SHOWING_FIELDS[4]!.field, ask }], ask);
    }
    const matched = matchPicks(picks, catalog);
    if (matched.missing.length > 0) {
      const ask = `${matched.missing.join(', ')} is not on the list. ${branch.name} listed ${listed.join('; ')}. Ask which of those, and how many of each. Do not invent a type. ${note}`.trim();
      throw askFor([{ field: SHOWING_FIELDS[4]!.field, ask }], ask);
    }
    return matched.priced;
  }

  #snackPicks(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice & { snack: string },
    catalog: readonly CatalogLine[],
  ): PricedPick[] {
    const choice = snackCounts(request.showing, catalog);
    if (choice === 'blank') {
      const listed = catalog.slice(0, 8).map((line) => `${line.label} ${line.naira}`);
      const ask = listed.length > 0
        ? `${branch.name} listed food: ${listed.join('; ')}. They can pick more than one, with a quantity for each. None is an answer. Do not invent a snack.`
        : 'Ask which snacks they want, and how many of each. None is an answer. Do not invent a snack.';
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    if (choice === 'none') return [];
    if (!choice) {
      const ask = 'Ask which snacks and how many of each, from the food list. None is an answer. Do not invent a snack.';
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    const matched = matchPicks(choice, catalog);
    if (matched.missing.length > 0 || catalog.length === 0) {
      const listed = catalog.slice(0, 8).map((line) => line.label);
      const ask = listed.length > 0
        ? `${matched.missing.join(', ') || showing.snack} is not on the food list. The page listed ${listed.join(', ')}. They can pick more than one, with a quantity for each. None is an answer.`
        : `${branch.name} did not list ${matched.missing.join(', ') || showing.snack}. None is an answer. Do not invent a snack price.`;
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    return matched.priced;
  }

  /**
   * Viva sells snacks only inside its ticket packages: a snack that names a
   * package (with or without the "Ticket, " prefix) is already paid for by that
   * ticket, so it adds no line of its own. Anything else is asked, not priced.
   */
  #vivaSnacks(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice & { snack: string },
    matched: VivaShowing | undefined,
  ): PricedPick[] {
    // The package names are the only snack words Viva lists, so the whole text is
    // matched against them before it is split on its own commas.
    const packageCatalog: CatalogLine[] = (matched?.tickets ?? []).map((line) => {
      const bare = line.name.replace(/^\s*ticket\s*,\s*/i, '');
      return { keys: [line.name, bare], naira: `${line.naira}.00`, label: line.name };
    });
    const choice = snackCounts(request.showing, packageCatalog);
    const packages = (matched?.tickets ?? []).slice(0, 8).map((line) => line.name);
    if (choice === 'blank') {
      const ask = packages.length > 0
        ? `${branch.name} sells snacks only inside its ticket packages: ${packages.join('; ')}. Ask which package, and set snack to none. Do not invent a snack price.`
        : 'Ask which snacks they want, and how many of each. None is an answer. Do not invent a snack.';
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    if (choice === 'none') return [];
    if (!choice) {
      const ask = 'Ask which snacks and how many of each, from the food list. None is an answer. Do not invent a snack.';
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    const included = (pick: Counted): boolean => (matched?.tickets ?? []).some((line) => {
      const name = foldName(line.name);
      const bare = name.startsWith('ticket') ? name.slice('ticket'.length) : name;
      const asked = foldName(pick.name);
      return asked !== '' && (asked === name || asked === bare);
    });
    const missing = choice.filter((pick) => !included(pick));
    if (missing.length > 0) {
      const ask = packages.length > 0
        ? `${branch.name} does not sell ${missing.map((pick) => pick.name).join(', ')} on its own; its snacks come inside the ticket packages: ${packages.join('; ')}. Ask which package, and set snack to none. Do not invent a snack price.`
        : `${branch.name} did not list ${missing.map((pick) => pick.name).join(', ')}. None is an answer. Do not invent a snack price.`;
      throw askFor([{ field: SHOWING_FIELDS[5]!.field, ask }], ask);
    }
    return [];
  }

  #priced(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    tickets: readonly PricedPick[],
    snacks: readonly PricedPick[],
    afterYes = '',
    source: { showtimeId?: string; perfcode?: string; bookUrl?: string } = {},
  ): QuoteTerms {
    const guest = this.#missingGuest(request.guest);
    const ticketMoney = sumPriced(tickets);
    const snackMoney = sumPriced(snacks);
    const total = add(ticketMoney, snackMoney);
    const lines = describePicks(tickets, snacks);
    if (guest.length > 0) {
      throw askFor(
        guest,
        `${branch.name} stated ${lines}. The total is ${formatMoney(total)}. State that, then ask first name, last name, email and phone. Do not send a cinema link.`,
      );
    }
    const pay = this.#missingPay(request.paymentMethod);
    if (pay.length > 0) {
      throw askFor(
        pay,
        `Summary: ${showing.film}, ${showing.date} ${showing.time}, ${lines}, ${request.guest?.firstName ?? ''} ${request.guest?.lastName ?? ''}, total ${formatMoney(total)} as the page stated. Wait for their yes. ${afterYes} Do not send a cinema or payment link. card means Agentcard fills the card, including the CVV. account means the account on that page, not one you invent.`.replace(/\s+/g, ' '),
      );
    }
    return this.#terms(request, branch, showing, tickets, snacks, source);
  }

  #terms(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    tickets: readonly PricedPick[],
    snacks: readonly PricedPick[],
    source: { showtimeId?: string; perfcode?: string; bookUrl?: string } = {},
  ): QuoteTerms {
    const unit = parseMoney(tickets[0]!.naira, 'NGN');
    const subtotal = sumPriced(tickets);
    const snack = sumPriced(snacks);
    const total = add(subtotal, snack);
    const now = this.#now();
    const quoteLines = [...tickets, ...snacks].map((line) => ({
      itemId: branch.id,
      title: line.label,
      quantity: line.quantity,
      unitPrice: parseMoney(line.naira, 'NGN'),
    }));
    const cinema: CinemaBooking = {
      branchId: branch.id,
      ...(source.showtimeId === undefined || source.showtimeId === '' ? {} : { showtimeId: source.showtimeId }),
      ...(source.perfcode === undefined || source.perfcode === '' ? {} : { perfcode: source.perfcode }),
      ...(source.bookUrl === undefined || source.bookUrl === '' ? {} : { bookUrl: source.bookUrl }),
      film: showing.film,
      date: showing.date,
      time: showing.time,
      tickets: tickets.map((line) => ({ name: line.label, quantity: line.quantity })),
      snacks: snacks.map((line) => ({ name: line.label, quantity: line.quantity })),
      guest: {
        firstName: (request.guest?.firstName ?? '').trim(),
        lastName: (request.guest?.lastName ?? '').trim(),
        email: (request.guest?.email ?? '').trim(),
        phone: (request.guest?.phone ?? '').trim(),
      },
    };
    return {
      merchant: this.id,
      itemId: branch.id,
      title: `${branch.name}. ${showing.film}. ${showing.date} ${showing.time}. ${describePicks(tickets, snacks)}`,
      quantity: showing.tickets,
      unitPrice: unit,
      subtotal,
      fees: { delivery: zeroMoney(), service: snack, other: [] },
      total,
      ...(quoteLines.length > 1 ? { lines: quoteLines } : {}),
      totalIsFinal: false,
      paymentMethod: request.paymentMethod ?? 'card',
      mode: 'handoff',
      cinema,
      delivery: {
        summary: `${request.guest?.firstName ?? ''} ${request.guest?.lastName ?? ''}`.trim(),
        targetHash: hashTerms({ showing, tickets, snacks, guest: request.guest }),
      },
      createdAt: now,
      expiresAt: now + 90_000,
    };
  }

  #missingCore(showing: QuoteRequest['showing']): AskedField[] {
    if (!showing) return SHOWING_FIELDS.slice(0, 4);
    const missing = [];
    if (showing.film.trim() === '') missing.push(SHOWING_FIELDS[0]!);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(showing.date)) missing.push(SHOWING_FIELDS[1]!);
    if (!/^\d{2}:\d{2}$/.test(showing.time)) missing.push(SHOWING_FIELDS[2]!);
    if (!Number.isInteger(showing.tickets) || showing.tickets < 1 || showing.tickets > 10) missing.push(SHOWING_FIELDS[3]!);
    return missing;
  }

  #branch(id: string): CinemaBranch {
    const branch = branchById(id);
    if (!branch || (branch.chain === 'filmhouse' && !this.#filmhouseOn)) {
      throw new CommerceError('not_found', 'that is not a cinema branch on the list');
    }
    return branch;
  }

  #missingShowing(showing: QuoteRequest['showing']): typeof SHOWING_FIELDS[number][] {
    if (!showing) return [...SHOWING_FIELDS];
    const missing = [];
    if (showing.film.trim() === '') missing.push(SHOWING_FIELDS[0]!);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(showing.date)) missing.push(SHOWING_FIELDS[1]!);
    if (!/^\d{2}:\d{2}$/.test(showing.time)) missing.push(SHOWING_FIELDS[2]!);
    if (!Number.isInteger(showing.tickets) || showing.tickets < 1 || showing.tickets > 10) missing.push(SHOWING_FIELDS[3]!);
    if ((showing.ticketType ?? '').trim() === '') missing.push(SHOWING_FIELDS[4]!);
    if ((showing.snack ?? '').trim() === '') missing.push(SHOWING_FIELDS[5]!);
    return missing;
  }

  #missingGuest(guest: QuoteRequest['guest']): typeof CINEMA_GUEST_FIELDS[number][] {
    if (!guest) return [...CINEMA_GUEST_FIELDS];
    const missing = [];
    if ((guest.firstName ?? '').trim() === '') missing.push(CINEMA_GUEST_FIELDS[0]!);
    if ((guest.lastName ?? '').trim() === '') missing.push(CINEMA_GUEST_FIELDS[1]!);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email)) missing.push(CINEMA_GUEST_FIELDS[2]!);
    if (guest.phone.trim().length < 7) missing.push(CINEMA_GUEST_FIELDS[3]!);
    return missing;
  }

  #missingPay(method: string | undefined): typeof CINEMA_PAY_FIELDS[number][] {
    if (method === 'card' || method === 'account') return [];
    return [...CINEMA_PAY_FIELDS];
  }
}

function foldName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function sameFilm(left: string, right: string): boolean {
  return foldName(left) !== '' && foldName(left) === foldName(right);
}

function zeroMoney(): Money {
  return { currency: 'NGN', units: 0 };
}

function times(money: Money, count: number): Money {
  return { currency: money.currency, units: money.units * count };
}

function add(left: Money, right: Money): Money {
  return { currency: left.currency, units: left.units + right.units };
}

interface Counted {
  readonly name: string;
  readonly quantity: number;
}

interface CatalogLine {
  readonly keys: readonly string[];
  readonly naira: string;
  readonly label: string;
}

interface PricedPick {
  readonly label: string;
  readonly naira: string;
  readonly quantity: number;
}

function ticketCounts(showing: QuoteRequest['showing'], tickets: number, catalog: readonly CatalogLine[] = []): Counted[] | null {
  if (showing?.ticketLines && showing.ticketLines.length > 0) {
    return validCounts(showing.ticketLines.map((line) => ({ name: line.type, quantity: line.quantity })));
  }
  const whole = (showing?.ticketType ?? '').trim();
  // A Viva ticket name carries commas of its own ("Ticket, Popcorn & Ice cream(BB)").
  // When the whole text is one line the page listed, it is one pick, not a list.
  if (whole !== '' && catalog.some((line) => line.keys.some((key) => sameFilm(key, whole)))) {
    return validCounts([{ name: whole, quantity: tickets }]);
  }
  return orderLines(whole, tickets);
}

function snackCounts(showing: QuoteRequest['showing'], catalog: readonly CatalogLine[] = []): Counted[] | null | 'blank' | 'none' {
  if (showing?.snacks && showing.snacks.length > 0) {
    return validCounts(showing.snacks.map((line) => ({ name: line.name, quantity: line.quantity })));
  }
  const text = (showing?.snack ?? '').trim();
  if (text === '') return 'blank';
  if (/^none$/i.test(text)) return 'none';
  if (catalog.some((line) => line.keys.some((key) => sameFilm(key, text)))) {
    return validCounts([{ name: text, quantity: 1 }]);
  }
  return orderLines(text, 1);
}

function orderLines(text: string, fallbackQuantity: number): Counted[] | null {
  const pieces = text.split(/[;,]/).map((part) => part.trim()).filter((part) => part !== '');
  if (pieces.length === 0) return null;
  if (pieces.length === 1 && !/^\d+\s*[x×]?\s+\S/.test(pieces[0]!)) {
    return validCounts([{ name: pieces[0]!, quantity: fallbackQuantity }]);
  }
  const lines: Counted[] = [];
  for (const piece of pieces) {
    const counted = /^(\d+)\s*[x×]?\s+(.+)$/.exec(piece);
    if (!counted) return null;
    lines.push({ name: counted[2]!.trim(), quantity: Number(counted[1]) });
  }
  return validCounts(lines);
}

function validCounts(lines: readonly Counted[]): Counted[] | null {
  const merged: Counted[] = [];
  for (const line of lines) {
    if (line.name.trim() === '' || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 10) return null;
    const found = merged.find((pick) => sameFilm(pick.name, line.name));
    if (found) {
      merged[merged.indexOf(found)] = { name: found.name, quantity: found.quantity + line.quantity };
      continue;
    }
    merged.push({ name: line.name.trim(), quantity: line.quantity });
  }
  return merged.length > 0 && merged.every((line) => line.quantity <= 10) ? merged : null;
}

function matchPicks(picks: readonly Counted[], catalog: readonly CatalogLine[]): { priced: PricedPick[]; missing: string[] } {
  const priced: PricedPick[] = [];
  const missing: string[] = [];
  for (const pick of picks) {
    const found = catalog.find((line) => line.keys.some((key) => sameFilm(key, pick.name)));
    if (!found) missing.push(pick.name);
    else priced.push({ label: found.label, naira: found.naira, quantity: pick.quantity });
  }
  return { priced, missing };
}

function sumPriced(lines: readonly PricedPick[]): Money {
  return lines.reduce((sum, line) => add(sum, times(parseMoney(line.naira, 'NGN'), line.quantity)), zeroMoney());
}

function describePicks(tickets: readonly PricedPick[], snacks: readonly PricedPick[]): string {
  const seats = tickets.map((line) => `${line.quantity} ${line.label} at ${line.naira}`).join(', ');
  const food = snacks.length > 0
    ? snacks.map((line) => `${line.quantity} ${line.label} at ${line.naira}`).join(', ')
    : 'no food';
  return `${seats}; ${food}`;
}
