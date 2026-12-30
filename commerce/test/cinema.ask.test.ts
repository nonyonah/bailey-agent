import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
import { filmhouseSnacks, filmhouseTariffs, passphraseFromScript } from '../src/merchants/cinema/filmhouse.ts';
import { formatGenesisDay, genesisBasketTotal, genesisTickets } from '../src/merchants/cinema/genesis.ts';
import { branchesNear } from '../src/merchants/cinema/branches.ts';
import { buildVivaBookingPayload, createVivaBooking, lagosLabel, type VivaShowtime } from '../src/merchants/cinema/viva.ts';
import { CommerceError } from '../src/core/errors.ts';

const context = { userId: 'cinema-test', city: 'Enugu', device: 'desktop' as const };
const delivery = {
  type: 'address' as const,
  address: { name: 'Ada', phone: '+2348012345678', street: 'Polo Park', city: 'Enugu', state: 'Enugu' },
};

describe('cinema branches', () => {
  it('picks Viva and Genesis in Enugu, not a Lagos screen', () => {
    const names = branchesNear('Enugu').map((branch) => branch.name);
    assert.deepEqual(names.sort(), ['Genesis Polo Park', 'Viva Enugu']);
  });

  it('prefers the area they named over every other screen in the city, and leaves Filmhouse off while it is disabled', () => {
    const names = branchesNear('Lekki').map((branch) => branch.name);
    assert.ok(names.includes('Genesis Lekki Purple'));
    assert.equal(names.includes('Genesis Maryland Mall'), false);
    assert.equal(names.some((name) => name.startsWith('Filmhouse')), false);
  });

  it('states this week\'s Viva films and does not invent a chain whose schedule was not read', async () => {
    const cinema = new CinemaAdapter({
      week: async (branchId) => branchId === 'cinema:viva:enugu'
        ? [{
            branchId,
            film: 'Dune: Part Three',
            when: 'Thu 24 Dec 13:50',
            screen: 'Screen 1',
            tickets: [{ name: 'Ticket, Popcorn & Ice cream', naira: 10000 }],
          }]
        : [],
      filmhouse: async () => [],
      genesis: async () => [],
    });
    const result = await cinema.search({ query: 'what is showing', limit: 10 }, context);
    assert.equal(result.items.length, 1);
    assert.match(result.items[0]!.title, /Viva Enugu/);
    assert.match(result.items[0]!.title, /Dune: Part Three/);
    assert.match(result.items[0]!.title, /Thu 24 Dec 13:50 Screen 1/);
    assert.match(result.items[0]!.title, /10,000/);
    assert.equal(result.items[0]!.url, '');
    assert.match(result.note ?? '', /Genesis Polo Park/);
    assert.doesNotMatch(JSON.stringify(result), /https?:/);
  });

  it('states Genesis times beside Viva, and leaves Filmhouse off while it is disabled', async () => {
    const cinema = new CinemaAdapter({
      week: async () => [],
      filmhouse: async (branchId) => branchId === 'cinema:filmhouse:lekki-imax'
        ? [{ branchId, film: 'Jumanji: Open World', when: 'Wed 24 Dec 22:30', screen: 'Premium screen 1', tickets: [] }]
        : [],
      genesis: async (branchId) => branchId === 'cinema:genesis:lekki-purple'
        ? [{ branchId, film: 'Avengers: Doomsday', when: 'Wed 24 Dec 21:50', screen: '', tickets: [] }]
        : [],
    });
    const result = await cinema.search({ query: 'what is showing this week', limit: 10 }, { ...context, city: 'Lekki' });
    const titles = result.items.map((item) => item.title).join('\n');
    assert.doesNotMatch(titles, /Filmhouse/);
    assert.match(titles, /Genesis Lekki Purple/);
    assert.match(titles, /Avengers: Doomsday/);
    assert.match(titles, /21:50/);
    assert.equal(result.items.every((item) => item.url === ''), true);
    assert.doesNotMatch(JSON.stringify(result), /https?:/);
  });

  it('lists each Genesis showtime once when the page repeats it in its hidden copy', async () => {
    const page = [
      '<h3><a href="http://genesiscinemas.com/lekki-purple/film/2921/avengers-doomsday">AVENGERS: DOOMSDAY</a></h3>',
      '<div class="jacro-showtime-list"><a class="perfbtn" href="https://genesiscinemas.com/lekki-purple/booknow/16530">14:30  </a><a class="perfbtn" href="https://genesiscinemas.com/lekki-purple/booknow/16531">17:20  </a></div>',
      '<div class="innercatdived" style="display:none;"><a class="perfbtn" href="https://genesiscinemas.com/lekki-purple/booknow/16530">14:30 </a><a class="perfbtn" href="https://genesiscinemas.com/lekki-purple/booknow/16531">17:20 </a></div>',
    ].join('');
    const read = formatGenesisDay('cinema:genesis:lekki-purple', page, '2026-12-29');
    assert.deepEqual(read.map((row) => row.when), ['Tue 29 Dec 14:30', 'Tue 29 Dec 17:20']);
    const cinema = new CinemaAdapter({
      week: async () => [],
      filmhouse: async () => [],
      genesis: async (branchId) => formatGenesisDay(branchId, page, '2026-12-29'),
    });
    const result = await cinema.search({ query: 'what is showing this week', limit: 10 }, { ...context, city: 'Lekki' });
    const title = result.items.find((item) => item.title.startsWith('Genesis Lekki Purple'))?.title ?? '';
    assert.match(title, /14:30/);
    assert.equal(title.split('14:30').length - 1, 1, 'the 14:30 showing is listed once');
    assert.equal(title.split('17:20').length - 1, 1, 'the 17:20 showing is listed once');
  });

  it('reads Filmhouse’s page key from their public script and does not keep one here', async () => {
    assert.deepEqual(genesisTickets(`ticket_data[0] = { "tpcode": "7YJ", 'description': "GC  DELUXE ", 'price': 12000.00 }; ticket_data[1] = { "tpcode": "44RT", 'description': "KIDS MOVIES TICKET 1", 'price': 5000.555 };`), [
      { name: 'GC DELUXE', naira: '12000.00', code: '7YJ' },
    ]);
    // Combo tickets at Festival and Maryland state their price with trailing
    // zeros (`17000.000000`): exact naira, not a fraction of a kobo.
    assert.deepEqual(genesisTickets(`ticket_data[0] = { "tpcode": "AVENG", 'description': "BLOCKBUSTERS COMBO", 'price': 17000.000000 }; ticket_data[1] = { "tpcode": "GC1", 'description': "GC COMBO ", 'price': 16000.000000 };`), [
      { name: 'BLOCKBUSTERS COMBO', naira: '17000.00', code: 'AVENG' },
      { name: 'GC COMBO', naira: '16000.00', code: 'GC1' },
    ]);
    assert.equal(formatGenesisDay('cinema:genesis:lekki-purple', '<h3>HEXED</h3><a href="https://genesiscinemas.com/lekki-purple/booknow/16406">09:30 </a>', '2026-12-25')[0]?.perfcode, '16406');
    assert.deepEqual(
      genesisBasketTotal('GC 3 TICKET ONLY\n\t1\t₦8000.00\tX\nBooking Fee\t₦200.00\nGrand Totals\n\t1\t₦8200.00\nTotal to pay by card\n\t\n₦8200.00\nBack\nConfirm'),
      { currency: 'NGN', units: 820_000 },
    );
    assert.equal(genesisBasketTotal('Please check your order and press "Confirm"'), null);
    assert.deepEqual(filmhouseTariffs({ data: { tariffs: [{ tariff_name: 'Premium Blockbuster', ticket_type_name: 'Non Member', display_price: '15000.00', price: '13333.3333' }] } }), [
      { name: 'Premium Blockbuster', ticketType: 'Non Member', naira: '15000.00' },
    ]);
    assert.deepEqual(filmhouseSnacks({ data: { result: [{ items: [{ product_name: 'Large Popcorn - Sugar', unit_price: 6000 }] }] } }), [
      { name: 'Large Popcorn - Sugar', ticketType: '', naira: '6000.00' },
    ]);
    assert.equal(passphraseFromScript('n().AES.encrypt(t,"page-key-from-their-script").toString()'), 'page-key-from-their-script');
    assert.equal(passphraseFromScript('no encrypt here'), null);
    const source = await readFile(new URL('../src/merchants/cinema/filmhouse.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /const PASSPHRASE/);
    assert.doesNotMatch(source, /ascvdWD34/);
  });

  it('does not assume Lagos when the city is missing', async () => {
    const cinema = new CinemaAdapter();
    await assert.rejects(
      cinema.search({ query: 'movies', limit: 5 }, { ...context, city: '' }),
      (error: CommerceError) => {
        assert.equal(error.code, 'invalid_input');
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /city/i);
        return true;
      },
    );
  });
});

describe('cinema quote', () => {
  it('asks for the film, the date, the time and the tickets before the guest fields', async () => {
    const cinema = new CinemaAdapter({ week: async () => [] });
    await assert.rejects(
      cinema.quote(
        { itemId: 'cinema:viva:enugu', quantity: 1, mode: 'handoff', delivery },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.deepEqual(error.details.fields, ['film', 'date', 'time', 'tickets']);
        return true;
      },
    );
  });

  it('asks for a Filmhouse ticket type the page listed, and does not treat Adult as one', async () => {
    const cinema = new CinemaAdapter({
      filmhouseEnabled: true,
      filmhouseQuote: async () => ({
        shows: [{ film: 'Avengers: Doomsday', time: '14:00', movieId: '175', showTimeId: '107788' }],
        tariffsFor: async () => ({
          tariffs: [{ name: 'Premium Blockbuster', ticketType: 'Non Member', naira: '15000.00' }],
          snacks: [{ name: 'Large Popcorn - Sugar', ticketType: '', naira: '6000.00' }],
        }),
      }),
    });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:filmhouse:lekki-imax',
          quantity: 1,
          mode: 'handoff',
          delivery,
          showing: { film: 'Avengers: Doomsday', date: '2026-12-25', time: '14:00', tickets: 1, ticketType: 'Adult', snack: 'none' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /Non Member/);
        assert.match(String(error.details.ask), /15000\.00/);
        assert.doesNotMatch(String(error.message), /did not answer in time/);
        return true;
      },
    );
  });

  it('prices several ticket types and several snacks at the amounts the page stated', async () => {
    const cinema = new CinemaAdapter({
      filmhouseEnabled: true,
      now: () => 1_700_000_000_000,
      filmhouseQuote: async () => ({
        shows: [{ film: 'Avengers: Doomsday', time: '14:00', movieId: '175', showTimeId: '107788' }],
        tariffsFor: async () => ({
          tariffs: [
            { name: 'Premium Blockbuster', ticketType: 'Non Member', naira: '15000.00' },
            { name: 'Kids', ticketType: 'Kids', naira: '8000.00' },
          ],
          snacks: [
            { name: 'Large Popcorn - Sugar', ticketType: '', naira: '6000.00' },
            { name: 'Medium Popcorn - Sugar', ticketType: '', naira: '5000.00' },
          ],
        }),
      }),
    });
    const terms = await cinema.quote(
      {
        itemId: 'cinema:filmhouse:lekki-imax',
        quantity: 1,
        mode: 'handoff',
        delivery,
        paymentMethod: 'card',
        showing: {
          film: 'Avengers: Doomsday',
          date: '2026-12-25',
          time: '14:00',
          tickets: 3,
          ticketLines: [
            { type: 'Non Member', quantity: 2 },
            { type: 'Kids', quantity: 1 },
          ],
          snacks: [
            { name: 'Large Popcorn - Sugar', quantity: 2 },
            { name: 'Medium Popcorn - Sugar', quantity: 1 },
          ],
        },
        guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
      },
      context,
    );
    assert.equal(terms.total.units, (2 * 1_500_000) + 800_000 + (2 * 600_000) + 500_000);
    assert.match(terms.title, /2 Non Member/);
    assert.match(terms.title, /2 Large Popcorn - Sugar/);
    assert.equal(JSON.stringify(terms).includes('http'), false);
  });

  it('asks again when the ticket types do not add up to the ticket count', async () => {
    const cinema = new CinemaAdapter({
      filmhouseEnabled: true,
      filmhouseQuote: async () => ({
        shows: [{ film: 'Avengers: Doomsday', time: '14:00', movieId: '175', showTimeId: '107788' }],
        tariffsFor: async () => ({
          tariffs: [{ name: 'Premium Blockbuster', ticketType: 'Non Member', naira: '15000.00' }],
          snacks: [],
        }),
      }),
    });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:filmhouse:lekki-imax',
          quantity: 1,
          mode: 'handoff',
          delivery,
          showing: { film: 'Avengers: Doomsday', date: '2026-12-25', time: '14:00', tickets: 3, ticketType: '2 Non Member' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /add up to 2/);
        assert.doesNotMatch(String(error.message), /did not answer in time/);
        return true;
      },
    );
  });

  it('quotes the Filmhouse ticket and snack the page stated', async () => {
    const cinema = new CinemaAdapter({
      filmhouseEnabled: true,
      now: () => 1_700_000_000_000,
      filmhouseQuote: async () => ({
        shows: [{ film: 'Avengers: Doomsday', time: '14:00', movieId: '175', showTimeId: '107788' }],
        tariffsFor: async () => ({
          tariffs: [{ name: 'Premium Blockbuster', ticketType: 'Non Member', naira: '15000.00' }],
          snacks: [{ name: 'Large Popcorn - Sugar', ticketType: '', naira: '6000.00' }],
        }),
      }),
    });
    const terms = await cinema.quote(
      {
        itemId: 'cinema:filmhouse:lekki-imax',
        quantity: 1,
        mode: 'handoff',
        delivery,
        paymentMethod: 'card',
        showing: { film: 'Avengers: Doomsday', date: '2026-12-25', time: '14:00', tickets: 1, ticketType: 'Non Member', snack: 'none' },
        guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
      },
      context,
    );
    assert.equal(terms.total.units, 1_500_000);
    assert.equal(terms.total.currency, 'NGN');
    assert.equal(JSON.stringify(terms).includes('http'), false);
  });

  it('accepts a Viva snack that is already inside the ticket package, and asks for one that is not', async () => {
    const cinema = new CinemaAdapter({
      week: async (branchId) => [{
        branchId,
        film: 'The Angry Birds Movie 3',
        when: 'Sat 26 Dec 12:05',
        screen: 'Screen 1',
        tickets: [
          { name: 'Ticket, Peanut, Ice cream & Drink(BB)', naira: 11000 },
          { name: 'Ticket, Popcorn & Ice cream(BB)', naira: 10000 },
        ],
      }],
    });
    const terms = await cinema.quote(
      {
        itemId: 'cinema:viva:enugu',
        quantity: 1,
        mode: 'handoff',
        delivery,
        paymentMethod: 'card',
        showing: { film: 'The Angry Birds Movie 3', date: '2026-12-26', time: '12:05', tickets: 1, ticketType: 'Ticket, Peanut, Ice cream & Drink(BB)', snack: 'Peanut, Ice cream & Drink(BB)' },
        guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
      },
      context,
    );
    assert.equal(terms.total.units, 1_100_000, 'the snack is inside the package price, not charged twice');
    assert.match(terms.title, /no food/);
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:viva:enugu',
          quantity: 1,
          mode: 'handoff',
          delivery,
          paymentMethod: 'card',
          showing: { film: 'The Angry Birds Movie 3', date: '2026-12-26', time: '12:05', tickets: 1, ticketType: 'Ticket, Popcorn & Ice cream(BB)', snack: 'Chicken Shawarma' },
          guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /ticket packages/);
        return true;
      },
    );
  });

  it('refuses a Viva snack that belongs to a package the order did not select', async () => {
    const cinema = new CinemaAdapter({
      week: async (branchId) => [{
        branchId,
        film: 'The Angry Birds Movie 3',
        when: 'Sat 26 Dec 12:05',
        screen: 'Screen 1',
        tickets: [
          { name: 'Ticket, Peanut, Ice cream & Drink(BB)', naira: 11000 },
          { name: 'Ticket, Popcorn & Ice cream(BB)', naira: 10000 },
        ],
      }],
    });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:viva:enugu',
          quantity: 1,
          mode: 'handoff',
          delivery,
          paymentMethod: 'card',
          showing: { film: 'The Angry Birds Movie 3', date: '2026-12-26', time: '12:05', tickets: 1, ticketType: 'Ticket, Peanut, Ice cream & Drink(BB)', snack: 'Popcorn & Ice cream(BB)' },
          guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /ticket packages/);
        assert.match(String(error.details.ask), /Popcorn & Ice cream\(BB\)/);
        return true;
      },
    );
  });

  it('refuses a Filmhouse branch while Filmhouse is disabled', async () => {
    const cinema = new CinemaAdapter({ filmhouseQuote: async () => null });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:filmhouse:lekki-imax',
          quantity: 1,
          mode: 'handoff',
          delivery,
          paymentMethod: 'card',
          showing: { film: 'Avengers: Doomsday', date: '2026-12-25', time: '14:00', tickets: 1, ticketType: 'Non Member', snack: 'none' },
          guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.code, 'not_found');
        return true;
      },
    );
  });

  it('asks for a Genesis ticket the guest step listed, and does not treat Adult as one', async () => {
    const cinema = new CinemaAdapter({
      genesisQuote: async () => ({
        perfcode: '16406',
        bookUrl: 'https://genesiscinemas.com/lekki-purple/booknow/16406/',
        tickets: [
          { name: 'GC DELUXE', naira: '12000.00', code: '7YJ' },
          { name: 'KIDS MOVIES TICKET 1', naira: '5000.00', code: '44RT' },
        ],
      }),
    });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:genesis:lekki-purple',
          quantity: 1,
          mode: 'handoff',
          delivery,
          showing: { film: 'HEXED', date: '2026-12-25', time: '09:30', tickets: 1, ticketType: 'Adult', snack: 'none' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /GC DELUXE 12000\.00/);
        assert.match(String(error.details.ask), /Continue as guest/);
        assert.doesNotMatch(String(error.message), /did not answer in time|https?:/);
        return true;
      },
    );
  });

  it('quotes the Genesis ticket the guest step stated', async () => {
    const cinema = new CinemaAdapter({
      now: () => 1_700_000_000_000,
      genesisQuote: async () => ({
        perfcode: '16406',
        bookUrl: 'https://genesiscinemas.com/lekki-purple/booknow/16406/',
        tickets: [{ name: 'GC DELUXE', naira: '12000.00', code: '7YJ' }],
      }),
    });
    const terms = await cinema.quote(
      {
        itemId: 'cinema:genesis:lekki-purple',
        quantity: 1,
        mode: 'handoff',
        delivery,
        paymentMethod: 'card',
        showing: { film: 'HEXED', date: '2026-12-25', time: '09:30', tickets: 2, ticketType: 'GC DELUXE', snack: 'none' },
        guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
      },
      context,
    );
    // The quote carries the flat ₦200 booking fee the review basket adds, so
    // the total the person approves is the total the basket asks them to pay.
    assert.equal(terms.subtotal.units, 2_400_000);
    assert.deepEqual(terms.fees.other, [{ currency: 'NGN', units: 20_000 }]);
    assert.equal(terms.total.units, 2_420_000);
    const { cinema: _booking, ...publicTerms } = terms;
    assert.equal(JSON.stringify(publicTerms).includes('http'), false);
  });

  it('carries a changed Genesis booking fee through the quote total', async () => {
    const cinema = new CinemaAdapter({
      now: () => 1_700_000_000_000,
      genesisBookingFee: '350.00',
      genesisQuote: async () => ({
        perfcode: '16406',
        bookUrl: 'https://genesiscinemas.com/lekki-purple/booknow/16406/',
        tickets: [{ name: 'GC DELUXE', naira: '12000.00', code: '7YJ' }],
      }),
    });
    const terms = await cinema.quote(
      {
        itemId: 'cinema:genesis:lekki-purple',
        quantity: 1,
        mode: 'handoff',
        delivery,
        paymentMethod: 'card',
        showing: { film: 'HEXED', date: '2026-12-25', time: '09:30', tickets: 2, ticketType: 'GC DELUXE', snack: 'none' },
        guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
      },
      context,
    );
    // The fee Genesis charges is its own; the quote carries the configured one so
    // the approved total is what the basket asks for.
    assert.equal(terms.subtotal.units, 2_400_000);
    assert.deepEqual(terms.fees.other, [{ currency: 'NGN', units: 35_000 }]);
    assert.equal(terms.total.units, 2_435_000);
  });

  it('offers Genesis card only: a bank transfer asks for card instead', async () => {
    const cinema = new CinemaAdapter({
      now: () => 1_700_000_000_000,
      genesisQuote: async () => ({
        perfcode: '16406',
        bookUrl: 'https://genesiscinemas.com/lekki-purple/booknow/16406/',
        tickets: [{ name: 'GC DELUXE', naira: '12000.00', code: '7YJ' }],
      }),
    });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:genesis:lekki-purple',
          quantity: 1,
          mode: 'handoff',
          delivery,
          paymentMethod: 'account',
          showing: { film: 'HEXED', date: '2026-12-25', time: '09:30', tickets: 2, ticketType: 'GC DELUXE', snack: 'none' },
          guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.match(String(error.details.ask), /Genesis can only be paid by card here/);
        assert.match(String(error.details.ask), /do not offer bank transfer/);
        return true;
      },
    );
  });

  it('still refuses to invent a price after they have answered', async () => {
    const cinema = new CinemaAdapter({ week: async () => [] });
    await assert.rejects(
      cinema.quote(
        {
          itemId: 'cinema:viva:enugu',
          quantity: 2,
          mode: 'handoff',
          delivery,
          showing: { film: 'Dune', date: '2026-01-10', time: '19:30', tickets: 2, ticketType: 'Regular', snack: 'none' },
          guest: { name: 'Ada Okonkwo', firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' },
          paymentMethod: 'card',
        },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.code, 'store_unavailable');
        assert.equal(error.details.needs, 'price');
        assert.match(String(error.details.say_this), /has not stated a ticket price/);
        assert.doesNotMatch(String(error.details.say_this), /did not answer in time|https?:/);
        return true;
      },
    );
  });
});

const VIVA_SHOWTIME: VivaShowtime = {
  id: '3dcf836f-b48d-43dc-a273-c38cc3915472',
  cinemaId: 'viv-a3972994',
  cinema: 'Viva Enugu',
  film: 'The Angry Birds Movie 3',
  startTime: '2026-12-26T11:05:00Z',
  tickets: [
    {
      id: '269043fd-ec9f-4646-9738-5696c6305471',
      ticketId: 'aa6145b4-35e8-4cba-8c37-324ea5c450dc',
      ticketName: 'Ticket, Popcorn & Ice cream(BB)',
      shortName: 'T, Popcorn & Ice(BB)',
      price: 10000,
      ticketPackage: {
        items: [
          { itemId: '320df913-f2a4-4e93-9b58-31839ee897fb', name: ' Ice Cream ', price: 1500, quantity: 1 },
          { itemId: '5512c60a-56c5-44e8-9237-dc38d768f8a4', name: 'Large Popcorn', price: 3500, quantity: 1 },
        ],
        itemParents: [],
        tickets: [{ ticketId: 'b5f333cf-7c83-4b4d-a163-7722541797a1', ticketName: ' Ticket only', quantity: 1, price: 5000 }],
      },
    },
  ],
};

const VIVA_GUEST = { firstName: 'Ada', lastName: 'Okonkwo', email: 'ada@example.com', phone: '+2348012345678' };

function vivaAdapter(overrides: Partial<ConstructorParameters<typeof CinemaAdapter>[0]> = {}): CinemaAdapter {
  return new CinemaAdapter({
    now: () => 1_700_000_000_000,
    week: async (branchId) => [{
      branchId,
      film: 'The Angry Birds Movie 3',
      when: lagosLabel('2026-12-26', '12:05'),
      screen: 'Screen 1',
      tickets: [{ name: 'Ticket, Popcorn & Ice cream(BB)', naira: 10000 }],
      showtimeId: '3dcf836f-b48d-43dc-a273-c38cc3915472',
      startTime: '2026-12-26T11:05:00Z',
    }],
    ...overrides,
  });
}

async function vivaTerms(cinema: CinemaAdapter) {
  return cinema.quote(
    {
      itemId: 'cinema:viva:enugu',
      quantity: 2,
      mode: 'handoff',
      delivery,
      paymentMethod: 'card',
      showing: { film: 'The Angry Birds Movie 3', date: '2026-12-26', time: '12:05', tickets: 2, ticketType: 'Ticket, Popcorn & Ice cream(BB)', snack: 'none' },
      guest: { name: 'Ada Okonkwo', ...VIVA_GUEST },
    },
    context,
  );
}

describe('cinema booking and payment', () => {
  it('prices a Viva ticket whose own name carries commas as one pick, and keeps the showtime for the booking', async () => {
    const terms = await vivaTerms(vivaAdapter());
    assert.equal(terms.total.units, 2_000_000);
    assert.equal(terms.paymentMethod, 'card');
    assert.equal(terms.cinema?.showtimeId, '3dcf836f-b48d-43dc-a273-c38cc3915472');
    assert.deepEqual(terms.cinema?.tickets, [{ name: 'Ticket, Popcorn & Ice cream(BB)', quantity: 2 }]);
    assert.equal(terms.cinema?.guest.firstName, 'Ada');
    assert.equal(terms.cinema?.guest.lastName, 'Okonkwo');
    assert.equal(JSON.stringify(terms).includes('http'), false);
  });

  it('builds the booking the cinema page sends, with the package lines and the guest', () => {
    const payload = buildVivaBookingPayload(VIVA_SHOWTIME, [{ name: 'Ticket, Popcorn & Ice cream(BB)', quantity: 2 }], VIVA_GUEST);
    assert.equal(payload.name, 'Ada Okonkwo');
    assert.equal(payload.email, 'ada@example.com');
    assert.equal(payload.phoneNumber, '+2348012345678');
    assert.equal(payload.cinemaId, 'viv-a3972994');
    assert.equal(payload.loyaltyBooking, false);
    assert.equal(payload.order.amount, 20000);
    assert.equal(payload.order.channelId, 'channel-1ced71');
    assert.equal(payload.order.sourceId, 'source-68fe65');
    assert.equal(payload.order.dateTimeReserved, '2026-12-26T11:05:00Z');
    assert.deepEqual(payload.order.ticketSales, [{
      ticketId: 'b5f333cf-7c83-4b4d-a163-7722541797a1',
      quantity: 2,
      packageTicketId: 'aa6145b4-35e8-4cba-8c37-324ea5c450dc',
      ticketName: ' Ticket only',
      showtimeId: '3dcf836f-b48d-43dc-a273-c38cc3915472',
      ticketPrice: 5000,
      priceCardTicketId: '269043fd-ec9f-4646-9738-5696c6305471',
      amount: 10000,
      seats: [],
    }]);
    assert.deepEqual(payload.order.itemSales.map((item) => [item.itemId, item.quantity, item.amount]), [
      ['320df913-f2a4-4e93-9b58-31839ee897fb', 2, 3000],
      ['5512c60a-56c5-44e8-9237-dc38d768f8a4', 2, 7000],
    ]);
  });

  it('creates the booking at the cinema and reads the payment page it opened', async () => {
    const seen: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get('authorization') ?? '', body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return Response.json({ data: { data: { bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' } } });
    }) as typeof fetch;
    const booking = await createVivaBooking(
      { showtime: VIVA_SHOWTIME, picks: [{ name: 'Ticket, Popcorn & Ice cream(BB)', quantity: 2 }], guest: VIVA_GUEST },
      fakeFetch,
      async () => 'token-from-their-script',
    );
    assert.deepEqual(booking, { bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' });
    assert.equal(seen[0]?.url, 'https://max-api.fusionintel.io/api/v1/Bookings/create-booking-with-nomba');
    assert.equal(seen[0]?.auth, 'Bearer token-from-their-script');
    assert.equal(seen[0]?.body.cinemaId, 'viv-a3972994');
    assert.equal((seen[0]?.body.order as Record<string, unknown>).amount, 20000);
  });

  it('creates the booking and returns the payment page it opened, with no approval page of ours', async () => {
    const cinema = vivaAdapter({
      showtime: async () => VIVA_SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
    });
    const terms = await vivaTerms(cinema);
    const ref = await cinema.startOrder({ terms, approvalUrl: 'https://review.test/approve', maxSpend: terms.total, userRefHash: 'u' }, context);
    assert.equal(ref.merchantOrderId, 'bk_1');
    assert.equal(ref.url, 'https://checkout.nomba.com/pay/abc12345');
  });

  it('hands back the bank account the cinema payment page states for a transfer', async () => {
    const cinema = vivaAdapter({
      showtime: async () => VIVA_SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' }),
      transfer: async () => ({
        bank: 'Nombank MFB',
        accountName: 'VIVA CINEMAS LTD',
        accountNumber: '7311061265',
        amount: '20000.00',
        currency: 'NGN',
        reference: 'ref-1',
        businessName: 'VIVA CINEMAS',
      }),
    });
    const terms = await vivaTerms(cinema);
    const order = { merchantOrderRef: null, statusUrl: null } as unknown as Parameters<CinemaAdapter['placeTransfer']>[0];
    const driven = await cinema.placeTransfer(order, context, terms);
    assert.equal(driven.instruction?.kind, 'transfer');
    assert.equal(driven.instruction?.bank, 'Nombank MFB');
    assert.equal(driven.instruction?.accountName, 'VIVA CINEMAS LTD');
    assert.equal(driven.instruction?.accountNumber, '7311061265');
    assert.equal(driven.instruction?.amount.units, 2_000_000);
    assert.equal(driven.instruction?.reference, 'ref-1');
    assert.equal(driven.placed.orderNumber, 'bk_1');
    assert.equal(driven.placed.statusUrl, 'https://checkout.nomba.com/pay/abc12345');
    assert.equal(JSON.stringify(driven.instruction).includes('http'), false);
  });

  it('reads the account again from the same payment page when the booking already exists', async () => {
    let booked = 0;
    const cinema = vivaAdapter({
      showtime: async () => VIVA_SHOWTIME,
      booking: async () => {
        booked += 1;
        return { bookingId: 'bk_1', paymentUrl: 'https://checkout.nomba.com/pay/abc12345' };
      },
      transfer: async () => ({
        bank: 'Nombank MFB',
        accountName: 'VIVA CINEMAS LTD',
        accountNumber: '7311061265',
        amount: '20000.00',
        currency: 'NGN',
        reference: 'ref-1',
        businessName: 'VIVA CINEMAS',
      }),
    });
    const terms = await vivaTerms(cinema);
    const order = { merchantOrderRef: 'bk_1', statusUrl: 'https://checkout.nomba.com/pay/abc12345' } as unknown as Parameters<CinemaAdapter['placeTransfer']>[0];
    const driven = await cinema.placeTransfer(order, context, terms);
    assert.equal(booked, 0);
    assert.equal(driven.instruction?.accountNumber, '7311061265');
    assert.equal(driven.placed.orderNumber, 'bk_1');
  });

  it('refuses to book a cinema whose payment page is not a Nomba checkout', async () => {
    const cinema = vivaAdapter({
      showtime: async () => VIVA_SHOWTIME,
      booking: async () => ({ bookingId: 'bk_1', paymentUrl: 'https://www.filmhouseng.com/pay/abc' }),
    });
    const terms = await vivaTerms(cinema);
    const order = { merchantOrderRef: null, statusUrl: null } as unknown as Parameters<CinemaAdapter['placeTransfer']>[0];
    await assert.rejects(
      cinema.placeTransfer(order, context, terms),
      (error: CommerceError) => {
        assert.equal(error.code, 'merchant_unsupported');
        return true;
      },
    );
  });
});
