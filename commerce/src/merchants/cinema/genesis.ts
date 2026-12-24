/**
 * Genesis showtimes, read from the same filter their buy-tickets page posts.
 *
 * A cinema id that is not on the live location list is not invented. A time
 * is taken from the page. A price is not, because that page does not state one.
 */
import { lagosLabel, weekDates, type VivaShowing } from './viva.ts';

const GENESIS_CINEMA: Readonly<Record<string, string>> = {
  'cinema:genesis:ceddi': '1',
  'cinema:genesis:asaba': '2',
  'cinema:genesis:benin': '3',
  'cinema:genesis:festac': '5',
  'cinema:genesis:maryland': '7',
  'cinema:genesis:owerri': '8',
  'cinema:genesis:port-harcourt': '9',
  'cinema:genesis:warri': '10',
  'cinema:genesis:lekki-purple': '11',
  'cinema:genesis:awka': '12',
  'cinema:genesis:uyo': '13',
};

const AJAX = 'https://genesiscinemas.com/wp-admin/admin-ajax.php';

export function genesisCinemaId(branchId: string): string | null {
  return GENESIS_CINEMA[branchId] ?? null;
}

export function formatGenesisDay(branchId: string, html: string, date: string): VivaShowing[] {
  if (!genesisCinemaId(branchId)) return [];
  const showings: VivaShowing[] = [];
  const blocks = html.split(/<h[1-6][^>]*>/i).slice(1);
  const titles = [...html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)];
  blocks.forEach((block, index) => {
    const film = strip(titles[index]?.[1] ?? '');
    if (film === '') return;
    const times = [...block.matchAll(/>(\d{1,2}:\d{2})\s*</g)].map((match) => match[1]!).filter((time, at, all) => all.indexOf(time) === at);
    if (times.length === 0) {
      if (/sold out/i.test(block)) showings.push({ branchId, film, when: `${date} sold out`, screen: '', tickets: [] });
      return;
    }
    for (const time of times) {
      const when = lagosLabel(date, time);
      if (when === '') continue;
      showings.push({ branchId, film, when, screen: '', tickets: [] });
    }
  });
  return showings;
}

export async function readGenesisWeek(branchId: string, now = new Date(), fetchImpl: typeof fetch = fetch): Promise<VivaShowing[]> {
  const cinemaId = genesisCinemaId(branchId);
  if (!cinemaId) return [];
  const days = await Promise.all(weekDates(now).map(async (date) => {
    const body = new URLSearchParams({
      action: 'jacro_filter_result',
      film_date: date,
      film_type: 'Now Showing',
      cinema_id: cinemaId,
    });
    const response = await fetchImpl(AJAX, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    if (!response.ok) throw new Error(`genesis schedule ${response.status}`);
    const payload = await response.json() as { html?: unknown };
    return formatGenesisDay(branchId, typeof payload.html === 'string' ? payload.html : '', date);
  }));
  return days.flat();
}

function strip(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
