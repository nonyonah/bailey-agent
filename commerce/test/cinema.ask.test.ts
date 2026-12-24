import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CinemaAdapter } from '../src/merchants/cinema/adapter.ts';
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
  it('asks for the film, the date, the time, the tickets, and the guest text fields', async () => {
    const cinema = new CinemaAdapter();
    await assert.rejects(
      cinema.quote(
        { itemId: 'cinema:viva:enugu', quantity: 1, mode: 'handoff', delivery },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.deepEqual(error.details.fields, ['film', 'date', 'time', 'tickets', 'ticket_type', 'snack', 'first_name', 'last_name', 'email', 'phone', 'payment_method']);
        return true;
      },
    );
  });

  it('still refuses to invent a price after they have answered', async () => {
    const cinema = new CinemaAdapter();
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
        assert.match(String(error.details.branch_url), /vivacinemas/);
        return true;
      },
    );
  });
});
