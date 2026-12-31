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
import { nombaCheckoutId, readNombaTransfer, type NombaTransferDetails } from '../../payments/pagewatch.ts';
import type { CardVault } from '../../payments/vault.ts';
import { CommerceError } from '../../core/errors.ts';
import type { CardConsent } from '../../core/consent.ts';
import { hashTerms } from '../../core/ids.ts';
import { formatMoney, parseMoney, type Money } from '../../core/money.ts';
import { askFor, CINEMA_GUEST_FIELDS, CINEMA_PAY_FIELDS, GENESIS_PAY_FIELDS, SHOWING_FIELDS, type AskedField } from '../ask.ts';
import { branchById, branchesNear, type CinemaBranch } from './branches.ts';
import { filmhouseLocationId, readFilmhouseQuote, readFilmhouseWeek, type FilmhouseShow, type StatedLine } from './filmhouse.ts';
import { GENESIS_BOOKING_FEE, genesisBasketTotal, genesisCinemaId, genesisSessionId, readGenesisQuote, readGenesisWeek, type GenesisTicket } from './genesis.ts';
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

/** Hosts the Genesis guest steps need: the page's own assets and its reCAPTCHA script. */
const GENESIS_PAGE_HOSTS = ['taposapp.com', 'google.com', 'gstatic.com'];

export class CinemaAdapter implements MerchantAdapter {
  readonly id = 'cinema';
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['paystack', 'card_vault', 'bank_transfer'];
  /** The cinema's own payment page takes the card or states the account; no approval page of ours. */
  readonly selfPays = true;
  /** Genesis hands its review basket to the person to pay on; Viva's card is filled here. */
  handsOff(terms: QuoteTerms): boolean {
    return terms.cinema !== undefined && genesisCinemaId(terms.cinema.branchId) !== null;
  }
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
  /** The flat booking fee Genesis adds at its review basket, as a naira amount. */
  readonly #genesisBookingFee: string;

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
    genesisBookingFee?: string;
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
    this.#genesisBookingFee = options.genesisBookingFee ?? GENESIS_BOOKING_FEE;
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
    const food = this.#vivaSnacks(request, branch, showing, matched, tickets);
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
    hooks?: { onTransaction?: (transactionId: string) => Promise<void> | void; cardConsent?: CardConsent },
  ): Promise<CardCheckoutResult> {
    const booking = terms?.cinema;
    if (!booking) throw new CommerceError('merchant_unsupported', 'the cinema quote is gone; quote the showing again');
    if (genesisCinemaId(booking.branchId)) {
      // Genesis is handoff-only: its own booking steps open the review basket and
      // the person pays on Genesis's own payment page by card. Nothing is charged
      // here, whatever card vault the deployment has.
      const provider = this.#provider;
      if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to open the Genesis payment page with');
      return this.#genesisCard(order, context, booking, provider);
    }
    const provider = this.#provider;
    if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to pay a cinema with');
    // A booking already made for this order keeps its own payment page: a retry
    // fills the card into that same page rather than opening a second booking.
    const existing = order.merchantOrderRef !== null && order.statusUrl !== null && nombaCheckoutId(order.statusUrl) !== null
      ? { bookingId: order.merchantOrderRef, paymentUrl: order.statusUrl }
      : null;
    // A page already handed to the person — or one a card was already filled
    // into — is never card-filled again on a retry: they may have paid it
    // already. The state itself says so (a handed-off marker, a handoff_
    // transaction, a filled card); the URL is only an extra signal, never the
    // thing the guard depends on.
    const prior = order.cardPayment ?? null;
    const priorFilled = prior !== null && (Array.isArray(prior.filled) ? prior.filled.length > 0 : typeof prior.filled === 'number' && prior.filled > 0);
    const priorHandedOff = prior !== null && (
      prior.handed_off === true
      || priorFilled
      || (typeof prior.card_transaction === 'string' && prior.card_transaction.startsWith('handoff_'))
    );
    if (existing === null && priorHandedOff) {
      throw new CommerceError('conflict', 'this order already handed a cinema payment page to the person; read the order instead of booking again', {
        order_id: order.id,
      });
    }
    const created = existing ?? await this.#book(booking);
    const paymentUrl = created.paymentUrl;
    if (paymentUrl === null || nombaCheckoutId(paymentUrl) === null) {
      throw new CommerceError('merchant_unsupported', 'the cinema did not open a payment page for this booking', {
        merchant_order_ref: created.bookingId,
        ...(paymentUrl === null ? {} : { status_url: paymentUrl }),
      });
    }
    const ref = { merchantOrderRef: created.bookingId, statusUrl: paymentUrl };
    const handedOver = prior !== null && (
      priorHandedOff
      || prior.approval_url === paymentUrl
      || prior.payment_url === paymentUrl
    );
    if (handedOver) {
      return {
        kind: 'pending',
        transactionId: `handoff_${created.bookingId}`,
        approvalUrl: paymentUrl,
        handedOff: true,
        ...ref,
        amount: order.total,
      };
    }
    // Viva's payment page is Nomba. The issued-card vault (Sapiom) and the
    // Crossmint vault both fill the card into that form once the person has
    // approved the order with their passkey; a vault without a card fill hands
    // the page over instead.
    if (vault.id !== 'sapiom' && vault.id !== 'crossmint') {
      return {
        kind: 'pending',
        transactionId: `handoff_${created.bookingId}`,
        approvalUrl: paymentUrl,
        handedOff: true,
        ...ref,
        amount: order.total,
      };
    }
    try {
      return await provider.run(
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
            ...(hooks?.onTransaction ? { onTransaction: hooks.onTransaction } : {}),
            ...(hooks?.cardConsent === undefined ? {} : { cardConsent: hooks.cardConsent }),
            submit: async () => {
              const pay = run.page.getByRole('button', { name: /^pay\b/i }).first();
              if ((await pay.count().catch(() => 0)) > 0) await pay.click({ timeout: 10_000 }).catch(() => undefined);
              await run.page.waitForTimeout(4_000);
            },
          });
          return { ...result, ...ref };
        },
      );
    } catch (error) {
      // The booking exists before the card is filled. When the vault cannot fill
      // the page — no card saved yet, a refused fill, a rail that is off — the
      // booking is still real: keep its reference on the order and hand the
      // person the cinema's own payment page instead of losing the booking and
      // booking the seats again on a retry. A card that may already have been
      // submitted (an unexpected error) is not handed off again.
      if (!(error instanceof CommerceError)) throw error;
      if (error.code === 'approval_required' && error.details.next_action === 'save_card') {
        throw new CommerceError(error.code, error.message, {
          ...error.details,
          merchant_order_ref: created.bookingId,
          status_url: paymentUrl,
        });
      }
      // A fill that may already have been submitted is not a handoff, and it is
      // not "nothing charged". Only a fill that never started is handed to the
      // cinema's page.
      const uncharged = error.code === 'approval_required'
        || error.code === 'rail_unavailable'
        || error.code === 'merchant_unsupported'
        || error.code === 'invalid_input'
        || error.code === 'merchant_blocked';
      if (!uncharged) throw error;
      return {
        kind: 'pending',
        transactionId: `handoff_${created.bookingId}`,
        approvalUrl: paymentUrl,
        handedOff: true,
        ...ref,
        amount: order.total,
      };
    }
  }

  /**
   * Genesis takes the guest through its own booking steps to the review basket
   * and hands the person that page to pay on. Nothing is charged here: the
   * cinema's page is where the card or the transfer happens.
   */
  async #genesisCard(
    order: StoredOrder,
    context: MerchantContext,
    booking: CinemaBooking,
    provider: BrowserProvider,
  ): Promise<CardCheckoutResult> {
    return provider.run(
      { userId: context.userId, city: context.city, device: context.device, allowlist: [...this.allowlist, ...GENESIS_PAGE_HOSTS] },
      async (run): Promise<CardCheckoutResult> => {
        const basket = await this.#genesisBasket(run, booking, order);
        return {
          kind: 'pending',
          transactionId: `handoff_${basket.session ?? 'genesis'}`,
          approvalUrl: basket.url,
          handedOff: true,
          merchantOrderRef: basket.session,
          statusUrl: basket.url,
          amount: basket.total,
        };
      },
    );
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
    readonly instruction?: {
      readonly kind: 'transfer';
      readonly method: string;
      readonly bank: string;
      readonly accountName: string;
      readonly accountNumber: string;
      readonly amount: Money;
      readonly reference?: string;
    };
    readonly handoff?: { readonly url: string; readonly amount: Money };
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

  /** Genesis's guest steps, then the review basket the person pays on. */
  async #genesisTransfer(
    order: StoredOrder,
    context: MerchantContext,
    booking: CinemaBooking,
  ): Promise<{
    readonly handoff: { readonly url: string; readonly amount: Money };
    readonly placed: { readonly orderNumber: string | null; readonly confirmed: boolean; readonly statusUrl: string | null };
  }> {
    const provider = this.#provider;
    if (!provider) throw new CommerceError('rail_unavailable', 'this deployment has no browser to create the cinema booking with');
    return provider.run(
      { userId: context.userId, city: context.city, device: context.device, allowlist: [...this.allowlist, ...GENESIS_PAGE_HOSTS] },
      async (run) => {
        const basket = await this.#genesisBasket(run, booking, order);
        return {
          handoff: { url: basket.url, amount: basket.total },
          placed: { orderNumber: basket.session, confirmed: false, statusUrl: basket.url },
        };
      },
    );
  }

  /** Drive Genesis's guest booking to its review basket and read the total it states. */
  async #genesisBasket(run: Run, booking: CinemaBooking, order: StoredOrder): Promise<{ frame: Frame; total: Money; url: string; session: string | null }> {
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
    // A combo ticket (Festival's BLOCKBUSTERS COMBO, for one) passes through a
    // products step before the guest details: nothing extra is added there, so
    // the step is skipped rather than selling a second popcorn.
    const afterTickets = await this.#genesisStep(run, ['enter_details', 'sell_concessions']);
    if (afterTickets.marker === 'sell_concessions') {
      const next = afterTickets.frame.locator('#sell-concessions-next-button');
      await next.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
      if ((await next.count().catch(() => 0)) > 0) {
        await next.click({ timeout: 10_000 });
      } else {
        const skip = afterTickets.frame.getByText(/skip this step/i).first();
        if ((await skip.count().catch(() => 0)) > 0) {
          await skip.click({ timeout: 10_000 });
        } else {
          throw new CommerceError('merchant_unsupported', 'Genesis asked to choose concessions and stated no way to skip that step; the booking was not completed and nothing was paid');
        }
      }
    }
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
    const url = basket.url();
    return { frame: basket, total, url, session: genesisSessionId(url) };
  }

  async #genesisFrame(run: Run, marker: string): Promise<Frame> {
    return (await this.#genesisStep(run, [marker])).frame;
  }

  /** The next Genesis booking frame to appear, whichever of the steps comes first. */
  async #genesisStep(run: Run, markers: readonly string[]): Promise<{ marker: string; frame: Frame }> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      for (const marker of markers) {
        const frame = run.page.frames().find((row) => row.url().includes('internet-ticketing') && row.url().includes(marker));
        if (frame) return { marker, frame };
      }
      await run.page.waitForTimeout(500);
    }
    throw new CommerceError('store_unavailable', 'the Genesis booking page did not reach its next step; nothing was paid');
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
      const seen = new Set<string>();
      for (const showing of showings) {
        const key = showing.perfcode ?? showing.showtimeId ?? `${showing.film}|${showing.when}|${showing.screen}`;
        if (seen.has(key)) continue;
        seen.add(key);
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
    // Genesis's review basket adds a flat booking fee the ticket step does not
    // state: the quote carries it so the total the person approves is the total
    // the basket asks them to pay, and the approved ceiling covers it. The fee is
    // configurable because Genesis sets it, not us.
    const bookingFee = parseMoney(this.#genesisBookingFee, 'NGN');
    return this.#priced(
      request,
      branch,
      showing,
      tickets,
      [],
      `Continue as guest. They accept the cinema terms on that step. The total includes the ₦${formatMoney(bookingFee)} booking fee Genesis adds at its review basket; the basket states the same final total before payment. Genesis cannot be paid by bank transfer from here; card is the only way, paid through Crossmint with the card in the Crossmint vault. Nothing is paid until the card pays.`,
      { perfcode: read.perfcode, bookUrl: read.bookUrl },
      [bookingFee],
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
    selected: readonly PricedPick[],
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
    // Only the packages this order actually selected pay for a snack: a package
    // the showing advertises but nobody chose does not cover it.
    const included = (pick: Counted): boolean => selected.some((line) => {
      const name = foldName(line.label);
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
    fees: readonly Money[] = [],
  ): QuoteTerms {
    const guest = this.#missingGuest(request.guest);
    const ticketMoney = sumPriced(tickets);
    const snackMoney = sumPriced(snacks);
    const total = add(add(ticketMoney, snackMoney), fees.reduce(add, zeroMoney()));
    const lines = describePicks(tickets, snacks);
    if (guest.length > 0) {
      throw askFor(
        guest,
        `${branch.name} stated ${lines}. The total is ${formatMoney(total)}. State that, then ask first name, last name, email and phone. Do not send a cinema link.`,
      );
    }
    const genesis = genesisCinemaId(branch.id) !== null;
    const pay = this.#missingPay(request.paymentMethod, genesis);
    if (pay.length > 0) {
      const payAsk = genesis
        ? 'At Genesis the card is paid on Genesis\'s own payment page: you pay there by card, and Genesis takes no bank transfer here. Offer card only.'
        : 'card means the card in your vault fills the Nomba page, including the CVV. account means the account on that page, not one you invent.';
      throw askFor(
        pay,
        `Summary: ${showing.film}, ${showing.date} ${showing.time}, ${lines}, ${request.guest?.firstName ?? ''} ${request.guest?.lastName ?? ''}, total ${formatMoney(total)} as the page stated. Wait for their yes. ${afterYes} Do not send a cinema or payment link. ${payAsk}`.replace(/\s+/g, ' '),
      );
    }
    return this.#terms(request, branch, showing, tickets, snacks, source, fees);
  }

  #terms(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    tickets: readonly PricedPick[],
    snacks: readonly PricedPick[],
    source: { showtimeId?: string; perfcode?: string; bookUrl?: string } = {},
    fees: readonly Money[] = [],
  ): QuoteTerms {
    const unit = parseMoney(tickets[0]!.naira, 'NGN');
    const subtotal = sumPriced(tickets);
    const snack = sumPriced(snacks);
    const total = add(add(subtotal, snack), fees.reduce(add, zeroMoney()));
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
      fees: { delivery: zeroMoney(), service: snack, other: fees },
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

  #missingPay(method: string | undefined, genesis: boolean): readonly AskedField[] {
    if (method === 'card') return [];
    // Genesis takes card only, paid on its own payment page: there is no bank
    // transfer to offer, so an account request is asked again as card.
    if (method === 'account' && !genesis) return [];
    return genesis ? [...GENESIS_PAY_FIELDS] : [...CINEMA_PAY_FIELDS];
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
