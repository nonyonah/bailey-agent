import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
import { filmhouseSnacks, filmhouseTariffs, passphraseFromScript } from '../src/merchants/cinema/filmhouse.ts';
import { formatGenesisDay, genesisTickets } from '../src/merchants/cinema/genesis.ts';
import { branchesNear } from '../src/merchants/cinema/branches.ts';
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

  it('prefers the area they named over every other screen in the city', () => {
    const names = branchesNear('Lekki').map((branch) => branch.name);
    assert.ok(names.includes('Filmhouse Lekki IMAX'));
    assert.equal(names.includes('Filmhouse Surulere'), false);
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

  it('states Filmhouse and Genesis times beside Viva when those schedules were read', async () => {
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
    assert.match(titles, /Filmhouse Lekki IMAX/);
    assert.match(titles, /Jumanji: Open World/);
    assert.match(titles, /Wed 24 Dec 22:30/);
    assert.match(titles, /Genesis Lekki Purple/);
    assert.match(titles, /Avengers: Doomsday/);
    assert.match(titles, /21:50/);
    assert.equal(result.items.every((item) => item.url === ''), true);
    assert.doesNotMatch(JSON.stringify(result), /https?:/);
  });

  it('reads Filmhouse’s page key from their public script and does not keep one here', async () => {
    assert.deepEqual(genesisTickets(`ticket_data[0] = { "tpcode": "7YJ", 'description': "GC  DELUXE ", 'price': 12000.00 }; ticket_data[1] = { "tpcode": "44RT", 'description': "KIDS MOVIES TICKET 1", 'price': 5000.555 };`), [
      { name: 'GC DELUXE', naira: '12000.00', code: '7YJ' },
    ]);
    assert.equal(formatGenesisDay('cinema:genesis:lekki-purple', '<h3>HEXED</h3><a href="https://genesiscinemas.com/lekki-purple/booknow/16406">09:30 </a>', '2026-12-25')[0]?.perfcode, '16406');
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

  it('asks for a Genesis ticket the guest step listed, and does not treat Adult as one', async () => {
    const cinema = new CinemaAdapter({
      genesisQuote: async () => ({
        perfcode: '16406',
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
        tickets: [{ name: 'GC DELUXE', naira: '12000.00', code: '7YJ' }],
      }),
    });
    const terms = await cinema.quote(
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
    );
    assert.equal(terms.total.units, 2_400_000);
    assert.equal(JSON.stringify(terms).includes('http'), false);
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
