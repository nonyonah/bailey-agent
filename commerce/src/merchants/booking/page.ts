/**
 * Booking.com search text, read in Bailey's browser. The chat never gets the URL.
 *
 * A rate is whatever naira amount that page states. A challenge page states none.
 */
import type { BrowserProvider } from '../../browser/session.ts';
import { CommerceError } from '../../core/errors.ts';
import type { Stay } from './adapter.ts';

const HOSTS = ['www.booking.com', 'booking.com'] as const;

export function bookingSearchUrl(stay: Stay): string {
  const params = new URLSearchParams({
    ss: stay.city,
    checkin: stay.checkIn,
    checkout: stay.checkOut,
    group_adults: String(stay.guests),
    no_rooms: '1',
    selected_currency: 'NGN',
    lang: 'en-gb',
  });
  return `https://www.booking.com/searchresults.html?${params.toString()}`;
}

export async function readBookingPage(provider: BrowserProvider, stay: Stay): Promise<string> {
  try {
    return await provider.run(
      { userId: `booking:${stay.city}`, city: stay.city, device: 'desktop', allowlist: HOSTS },
      async (run) => {
        await run.open(bookingSearchUrl(stay));
        await run.page
          .waitForFunction(() => /₦|NGN\s*\d|captcha|robot/i.test(document.body?.innerText ?? ''), undefined, { timeout: 20_000 })
          .catch(() => undefined);
        const text = (await run.page.evaluate(() => (document.body?.innerText ?? '').slice(0, 80_000))) as string;
        if (!/₦|NGN\s*\d/.test(text)) {
          throw new CommerceError('store_unavailable', 'Booking.com did not state a rate', {
            needs: 'price',
            say_this: 'Booking.com did not state a rate for that stay. Do not invent one, and do not send a Booking.com link. This is not a silence.',
          });
        }
        return text;
      },
    );
  } catch (error) {
    const say = 'Booking.com could not be read just now. Do not invent a rate, and do not send a Booking.com link. This is not a silence.';
    if (error instanceof CommerceError) {
      if (typeof error.details.say_this === 'string' && error.details.say_this !== '') throw error;
      throw new CommerceError(error.code, error.message, { ...error.details, needs: 'price', say_this: say });
    }
    throw new CommerceError('store_unavailable', 'Booking.com did not state a rate', { needs: 'price', say_this: say });
  }
}
