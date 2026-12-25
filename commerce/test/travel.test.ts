/**
 * A flight and a hotel are opencommerce. A named shop is not rewritten,
 * and a field the person did not say is not added to the ask.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isFlightSearch, isHotelSearch, travelAsk } from '../src/merchants/travel.ts';

describe('travel routing', () => {
  it('sends a flight and a hotel to opencommerce', () => {
    assert.equal(isFlightSearch('', 'a flight from Lagos to Abuja'), true);
    assert.equal(isHotelSearch('', 'a flight from Lagos to Abuja'), false);
    assert.equal(isHotelSearch('', 'hotel in Enugu for Friday'), true);
    assert.equal(isFlightSearch('', 'hotel in Enugu for Friday'), false);
    assert.equal(isFlightSearch('flights', 'rice'), true);
    assert.equal(isHotelSearch('booking', 'rice'), true);
    assert.equal(isHotelSearch('opencommerce', 'a hotel in Enugu'), true);
    assert.equal(isFlightSearch('', 'rice'), false);
    assert.equal(isHotelSearch('', 'rice'), false);
    assert.equal(isFlightSearch('', 'fly spray'), false);
    assert.equal(isFlightSearch('chowdeck', 'a flight from Lagos to Abuja'), false);
    assert.equal(isHotelSearch('cinema', 'hotel transylvania'), false);
  });

  it('treats a stated route as a seat even when the query does not say flight', () => {
    assert.equal(isFlightSearch('', 'tomorrow', { origin: 'LOS', destination: 'ABV' }), true);
    assert.equal(isFlightSearch('konga', 'tomorrow', { origin: 'LOS', destination: 'ABV' }), false);
    assert.equal(isHotelSearch('', 'tomorrow', ), false);
  });

  it('folds only the fields they already gave, and does not repeat them', () => {
    assert.equal(
      travelAsk({ query: 'flight', origin: 'LOS', destination: 'ABV', departureDate: '2026-12-28', adults: 1 }),
      'flight from LOS to ABV on 2026-12-28 1 adult',
    );
    assert.equal(
      travelAsk({ query: 'a flight from Lagos to Abuja on 2026-12-28', origin: 'Lagos', destination: 'Abuja', adults: 2 }),
      'a flight from Lagos to Abuja on 2026-12-28 2 adults',
    );
    assert.equal(travelAsk({ query: 'hotel', city: 'Enugu', checkIn: '2026-12-28', checkOut: '2026-12-30', adults: 2 }), 'hotel check-in 2026-12-28 check-out 2026-12-30 in Enugu 2 adults');
  });
});
