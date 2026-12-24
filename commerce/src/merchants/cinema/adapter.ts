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
import { askFor, CINEMA_GUEST_FIELDS, CINEMA_PAY_FIELDS, SHOWING_FIELDS } from '../ask.ts';
import { branchById, branchesNear, type CinemaBranch } from './branches.ts';
import { filmhouseLocationId, readFilmhouseWeek } from './filmhouse.ts';
import { genesisCinemaId, readGenesisWeek } from './genesis.ts';
import { readVivaWeek, vivaCinemaId, type VivaShowing } from './viva.ts';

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
  readonly allowlist = ['www.filmhouseng.com', 'filmhouseng.com', 'genesiscinemas.com', 'www.genesiscinemas.com', 'web.vivacinemas.com', 'vivacinemas.com'];
  readonly #week: (branchId: string) => Promise<VivaShowing[]>;
  readonly #filmhouse: (branchId: string) => Promise<VivaShowing[]>;
  readonly #genesis: (branchId: string) => Promise<VivaShowing[]>;

  constructor(options: {
    week?: (branchId: string) => Promise<VivaShowing[]>;
    filmhouse?: (branchId: string) => Promise<VivaShowing[]>;
    genesis?: (branchId: string) => Promise<VivaShowing[]>;
  } = {}) {
    this.#week = options.week ?? readVivaWeek;
    this.#filmhouse = options.filmhouse ?? readFilmhouseWeek;
    this.#genesis = options.genesis ?? readGenesisWeek;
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
    const missing = [
      ...this.#missingShowing(request.showing),
      ...this.#missingGuest(request.guest),
      ...this.#missingPay(request.paymentMethod),
    ];
    if (missing.length > 0) {
      throw askFor(missing, `${branch.name} will not take a booking until they have answered`);
    }
    // The page states the price. A number written here would be a guess.
    throw new CommerceError('store_unavailable', `${branch.name} has not stated a ticket price yet`, {
      needs: 'price',
      ask: 'The choices are recorded. Read the total from the cinema page before quoting. Do not invent one. After they pay by card or by the account on that page, watch until it is paid or unsuccessful and tell them which. Never ask for a card number or CVV in chat.',
      branch_url: branch.url,
      film: request.showing?.film,
      date: request.showing?.date,
      time: request.showing?.time,
      tickets: request.showing?.tickets,
    });
  }

  async startOrder(request: StartOrderRequest, _context: MerchantContext): Promise<MerchantOrderRef> {
    const branch = this.#branch(request.terms.itemId);
    return { merchantOrderId: `handoff_${branch.id}` };
  }

  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }

  async #schedule(branches: readonly CinemaBranch[]): Promise<{ items: SearchItem[]; unread: string[] }> {
    const items: SearchItem[] = [];
    const unread: string[] = [];
    for (const branch of branches) {
      const reader = vivaCinemaId(branch.id) ? this.#week : filmhouseLocationId(branch.id) ? this.#filmhouse : genesisCinemaId(branch.id) ? this.#genesis : null;
      if (!reader) {
        unread.push(branch.name);
        continue;
      }
      let showings: VivaShowing[] = [];
      try {
        showings = await reader(branch.id);
      } catch {
        unread.push(branch.name);
        continue;
      }
      if (showings.length === 0) {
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
