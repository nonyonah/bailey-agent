import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FlightsAdapter } from '../src/merchants/flights/adapter.ts';
import { lowestFare } from '../src/merchants/flights/parse.ts';
import { CommerceError } from '../src/core/errors.ts';

const context = { userId: 'flight-test', city: 'Enugu', device: 'desktop' as const };
const delivery = {
  type: 'address' as const,
  address: { name: 'Ada', phone: '+2348012345678', street: 'Independence Layout', city: 'Enugu', state: 'Enugu' },
};
const traveler = {
  name: 'Ada Okonkwo',
  dateOfBirth: '1990-05-12',
  gender: 'f' as const,
  email: 'ada@example.com',
  phone: '+2348012345678',
};

describe('flight search', () => {
  it('asks for the route instead of assuming Lagos or one adult', async () => {
    const flights = new FlightsAdapter();
    await assert.rejects(
      flights.search({ query: 'a flight', limit: 5 }, context),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.deepEqual(error.details.fields, ['origin', 'destination', 'date', 'adults']);
        return true;
      },
    );
  });

  it('does not invent an airport code for a city that is not on the list', async () => {
    const flights = new FlightsAdapter();
    await assert.rejects(
      flights.search(
        { query: 'a flight', limit: 5, origin: 'Ibadan', destination: 'Abuja', departureDate: '2026-01-12', adults: 1 },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.details.needs, 'answer');
        assert.deepEqual(error.details.fields, ['origin']);
        assert.match(String(error.details.ask), /none is guessed/i);
        return true;
      },
    );
  });

  it('returns Wakanow’s own search and no fare', async () => {
    const flights = new FlightsAdapter();
    const result = await flights.search(
      { query: 'a flight', limit: 5, origin: 'Enugu', destination: 'Lagos', departureDate: '2026-01-12', adults: 2 },
      context,
    );
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.price.units, 0);
    assert.match(result.items[0]?.url ?? '', /origin=ENU/);
    assert.match(result.items[0]?.url ?? '', /destination=LOS/);
    assert.match(result.items[0]?.url ?? '', /adults=2/);
    assert.match(result.note ?? '', /Travu/);
    assert.doesNotMatch(result.note ?? '', /₦/);
  });
});

describe('flight quote', () => {
  it('asks for the traveler before it will look at a fare', async () => {
    const flights = new FlightsAdapter();
    await assert.rejects(
      flights.quote(
        { itemId: 'wakanow:ENU:LOS:2026-01-12:1', quantity: 1, mode: 'handoff', delivery },
        context,
      ),
      (error: CommerceError) => {
        assert.deepEqual(error.details.fields, ['name', 'date_of_birth', 'gender', 'email', 'phone']);
        return true;
      },
    );
  });

  it('refuses to invent a fare when the page has not stated one', async () => {
    const flights = new FlightsAdapter({ readPage: async () => 'Searching available flights' });
    await assert.rejects(
      flights.quote(
        { itemId: 'wakanow:ENU:LOS:2026-01-12:1', quantity: 1, mode: 'handoff', delivery, traveler },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.code, 'store_unavailable');
        assert.equal(error.details.needs, 'price');
        assert.match(String(error.details.search_url), /wakanow\.com\/flights\/search/);
        return true;
      },
    );
  });

  it('quotes only the fare the page stated', async () => {
    const flights = new FlightsAdapter({
      readPage: async () => 'Air Peace ₦85,400\nIbom Air ₦91,200\n',
      now: () => 1_700_000_000_000,
    });
    const terms = await flights.quote(
      { itemId: 'wakanow:ENU:LOS:2026-01-12:1', quantity: 1, mode: 'handoff', delivery, traveler },
      context,
    );
    assert.equal(terms.total.units, 8_540_000);
    assert.equal(terms.totalIsFinal, false);
    assert.match(terms.title, /Air Peace/);
    assert.equal(lowestFare('no price here'), null);
  });
});
