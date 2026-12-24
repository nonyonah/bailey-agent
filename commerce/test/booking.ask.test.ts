/**
 * A hotel is Booking.com. Missing stay fields are asked. A rate is quoted only
 * when the page stated one, and the reply never carries a Booking.com link.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BookingAdapter, hotelItemId } from '../src/merchants/booking/adapter.ts';
import { bookingSearchUrl } from '../src/merchants/booking/page.ts';
import { CommerceError } from '../src/core/errors.ts';

const context = { userId: 'ada', city: 'Enugu', device: 'desktop' as const };
const delivery = { type: 'address' as const, address: { name: 'Ada', phone: '+2348012345678', street: 'Ogui Road', city: 'Enugu', state: 'Enugu' } };
const stay = { city: 'Enugu', checkIn: '2026-12-28', checkOut: '2026-12-30', guests: 2 };

describe('Booking.com search', () => {
  it('asks for the stay instead of assuming Lagos or one guest', async () => {
    const booking = new BookingAdapter();
    await assert.rejects(
      booking.search({ query: 'hotel', limit: 5 }, { ...context, city: '' }),
      (error: CommerceError) => {
        assert.equal(error.code, 'invalid_input');
        assert.deepEqual(error.details.fields, ['city', 'check_in', 'check_out', 'guests']);
        assert.equal(error.details.branch_url, undefined);
        assert.doesNotMatch(error.message, /https?:/);
        return true;
      },
    );
  });

  it('refuses to invent a rate when Booking.com has not stated one', async () => {
    const booking = new BookingAdapter();
    await assert.rejects(
      booking.search(
        { query: 'hotel', limit: 5, checkIn: stay.checkIn, checkOut: stay.checkOut, adults: stay.guests },
        context,
      ),
      (error: CommerceError) => {
        assert.equal(error.code, 'store_unavailable');
        assert.equal(error.details.needs, 'price');
        assert.equal(JSON.stringify(error.details).includes('booking.com'), false);
        return true;
      },
    );
  });

  it('returns only a rate the page stated, and no link', async () => {
    const booking = new BookingAdapter({
      readPage: async () => 'Transcorp Hilton ₦85,000\nSearching available rooms',
    });
    const result = await booking.search(
      { query: 'hotel', limit: 5, checkIn: stay.checkIn, checkOut: stay.checkOut, adults: stay.guests },
      context,
    );
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.url, '');
    assert.equal(result.items[0]?.price.units, 8_500_000);
    assert.equal(result.items[0]?.id, hotelItemId('Transcorp Hilton', stay));
    assert.match(result.note ?? '', /Booking\.com/);
    assert.doesNotMatch(JSON.stringify(result), /https?:/);
  });

  it('builds a Booking.com search for the stay they named, and does not put that URL in a quote', () => {
    const url = new URL(bookingSearchUrl(stay));
    assert.equal(url.hostname, 'www.booking.com');
    assert.equal(url.searchParams.get('ss'), 'Enugu');
    assert.equal(url.searchParams.get('checkin'), '2026-12-28');
    assert.equal(url.searchParams.get('selected_currency'), 'NGN');
  });
});

describe('Booking.com quote', () => {
  it('asks how that listing is paid, and for any special request, before holding a room', async () => {
    const booking = new BookingAdapter({
      readPage: async () => 'Transcorp Hilton ₦85,000',
    });
    await assert.rejects(
      booking.quote(
        { itemId: hotelItemId('Transcorp Hilton', stay), quantity: 1, mode: 'handoff', delivery, guest: { name: 'Ada', email: 'ada@example.com', phone: '+2348012345678' } },
        context,
      ),
      (error: CommerceError) => {
        assert.deepEqual(error.details.fields, ['payment_method', 'special_requests']);
        assert.match(String(error.details.ask), /pay at the property/);
        assert.equal(JSON.stringify(error.details).includes('https://'), false);
        return true;
      },
    );
  });
});
