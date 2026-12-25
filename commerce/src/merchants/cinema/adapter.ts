/**
 * Filmhouse, Genesis and Viva, as a guest.
 *
 * The branch is picked from the person's city. Every text field and every
 * choice — film, date, time, tickets, name, email, phone — is asked before it
 * is filled. This adapter does not invent a ticket price: the cinema's own
 * page states that, and a quote without it is refused.
 */
import type {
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
import { CommerceError } from '../../core/errors.ts';
import { hashTerms } from '../../core/ids.ts';
import { formatMoney, parseMoney, type Money } from '../../core/money.ts';
import { askFor, CINEMA_GUEST_FIELDS, CINEMA_PAY_FIELDS, SHOWING_FIELDS, type AskedField } from '../ask.ts';
import { branchById, branchesNear, type CinemaBranch } from './branches.ts';
import { filmhouseLocationId, readFilmhouseQuote, readFilmhouseWeek, type FilmhouseShow, type StatedLine } from './filmhouse.ts';
import { genesisCinemaId, readGenesisQuote, readGenesisWeek, type GenesisTicket } from './genesis.ts';
import { lagosLabel, readVivaWeek, vivaCinemaId, type VivaShowing } from './viva.ts';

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

export class CinemaAdapter implements MerchantAdapter {
  readonly id = 'cinema';
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['paystack', 'card_vault', 'bank_transfer'];
  readonly allowlist = ['www.filmhouseng.com', 'filmhouseng.com', 'genesiscinemas.com', 'www.genesiscinemas.com', 'eu.internet-ticketing.com', 'web.vivacinemas.com', 'vivacinemas.com'];
  readonly #week: (branchId: string) => Promise<VivaShowing[]>;
  readonly #filmhouse: (branchId: string) => Promise<VivaShowing[]>;
  readonly #genesis: (branchId: string) => Promise<VivaShowing[]>;
  readonly #filmhouseQuote: (branchId: string, date: string) => Promise<{ shows: FilmhouseShow[]; tariffsFor: (show: FilmhouseShow) => Promise<{ tariffs: StatedLine[]; snacks: StatedLine[] }> } | null>;
  readonly #genesisQuote: (branchId: string, date: string, film: string, time: string) => Promise<{ tickets: GenesisTicket[]; perfcode: string } | null>;
  readonly #now: () => number;

  constructor(options: {
    week?: (branchId: string) => Promise<VivaShowing[]>;
    filmhouse?: (branchId: string) => Promise<VivaShowing[]>;
    genesis?: (branchId: string) => Promise<VivaShowing[]>;
    filmhouseQuote?: (branchId: string, date: string) => Promise<{ shows: FilmhouseShow[]; tariffsFor: (show: FilmhouseShow) => Promise<{ tariffs: StatedLine[]; snacks: StatedLine[] }> } | null>;
    genesisQuote?: (branchId: string, date: string, film: string, time: string) => Promise<{ tickets: GenesisTicket[]; perfcode: string } | null>;
    now?: () => number;
  } = {}) {
    this.#week = options.week ?? readVivaWeek;
    this.#filmhouse = options.filmhouse ?? readFilmhouseWeek;
    this.#genesis = options.genesis ?? readGenesisWeek;
    this.#filmhouseQuote = options.filmhouseQuote ?? readFilmhouseQuote;
    this.#genesisQuote = options.genesisQuote ?? readGenesisQuote;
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
      throw new CommerceError('not_found', `no Filmhouse, Genesis or Viva branch is listed for ${place}`, {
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
    const food = this.#snackPicks(request, branch, showing, []);
    return this.#priced(request, branch, showing, tickets, food);
  }

  async startOrder(_request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    throw new CommerceError(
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
    return this.#priced(request, branch, showing, tickets, food, 'Filmhouse then asks how they collect the tickets, and a bot wall sits in front of card and transfer.');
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
    const picks = ticketCounts(request.showing, showing.tickets);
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
    const choice = snackCounts(request.showing);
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

  #priced(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    tickets: readonly PricedPick[],
    snacks: readonly PricedPick[],
    afterYes = '',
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
    return this.#terms(request, branch, showing, tickets, snacks);
  }

  #terms(
    request: QuoteRequest,
    branch: CinemaBranch,
    showing: ShowingChoice,
    tickets: readonly PricedPick[],
    snacks: readonly PricedPick[],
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
    if (!branch) throw new CommerceError('not_found', 'that is not a cinema branch on the list');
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

function sameFilm(left: string, right: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return fold(left) !== '' && fold(left) === fold(right);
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

function ticketCounts(showing: QuoteRequest['showing'], tickets: number): Counted[] | null {
  if (showing?.ticketLines && showing.ticketLines.length > 0) {
    return validCounts(showing.ticketLines.map((line) => ({ name: line.type, quantity: line.quantity })));
  }
  return orderLines(showing?.ticketType ?? '', tickets);
}

function snackCounts(showing: QuoteRequest['showing']): Counted[] | null | 'blank' | 'none' {
  if (showing?.snacks && showing.snacks.length > 0) {
    return validCounts(showing.snacks.map((line) => ({ name: line.name, quantity: line.quantity })));
  }
  const text = (showing?.snack ?? '').trim();
  if (text === '') return 'blank';
  if (/^none$/i.test(text)) return 'none';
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
