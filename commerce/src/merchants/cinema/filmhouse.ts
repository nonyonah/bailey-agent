/**
 * Filmhouse showtimes, read from the same schedule their site asks.
 *
 * A location id that was not on a live list response is not invented. The
 * list does not state a ticket price, so none is added here.
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { lagosLabel, weekDates, type VivaShowing } from './viva.ts';

const FILMHOUSE_LOCATION: Readonly<Record<string, string>> = {
  'cinema:filmhouse:dugbe': '4',
  'cinema:filmhouse:landmark': '5',
  'cinema:filmhouse:lekki-imax': '6',
  'cinema:filmhouse:surulere': '7',
  'cinema:filmhouse:circle-mall': '8',
  'cinema:filmhouse:ikota': '9',
  'cinema:filmhouse:oniru': '10',
  'cinema:filmhouse:palms-lekki': '11',
  'cinema:filmhouse:benin': '12',
  'cinema:filmhouse:samonda': '13',
  'cinema:filmhouse:akure': '14',
  'cinema:filmhouse:ilorin': '19',
  'cinema:filmhouse:jericho': '21',
};

const PROXY = 'https://www.filmhouseng.com/api/external';
const HOME = 'https://www.filmhouseng.com/';

/** Their public page key, read when a schedule is asked, never stored in this repo. */
let pageKey: string | null = null;

export function filmhouseLocationId(branchId: string): string | null {
  return FILMHOUSE_LOCATION[branchId] ?? null;
}

export function formatFilmhouseDay(branchId: string, payload: unknown, date: string): VivaShowing[] {
  if (!filmhouseLocationId(branchId)) return [];
  const movies = moviesOf(payload);
  const showings: VivaShowing[] = [];
  for (const movie of movies) {
    const film = text(movie.movie_name);
    if (film === '') continue;
    for (const experience of experiencesOf(movie)) {
      for (const show of showsOf(experience)) {
        const session = text(show.session_start_date) || date;
        const when = lagosLabel(session, text(show.show_time_hours).replace('.', ':'));
        if (when === '') continue;
        const soldOut = show.sold_out === true;
        showings.push({
          branchId,
          film,
          when: soldOut ? `${when} sold out` : when,
          screen: text(show.screen_name),
          tickets: [],
        });
      }
    }
  }
  return showings;
}

export async function readFilmhouseWeek(branchId: string, now = new Date(), fetchImpl: typeof fetch = fetch): Promise<VivaShowing[]> {
  const locationId = filmhouseLocationId(branchId);
  if (!locationId) return [];
  const password = await filmhousePageKey(fetchImpl);
  const days = await Promise.all(weekDates(now).map(async (date) => {
    const response = await fetchImpl(PROXY, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ payload: encrypt({ endpoint: 'cms_widget/index', method: 'POST', data: {
        api: 'list',
        cinema_location_id: locationId,
        page_number: 1,
        session_date: date,
        has_limit: 0,
        per_page: 100,
        theater_experiance: '',
        group_to_theater_experiance: true,
        sales_channel_id: 1,
        widget_id: 'movie_calendar',
      }, headers: {}, langId: '' }, password) }),
    });
    if (!response.ok) throw new Error(`filmhouse schedule ${response.status}`);
    return formatFilmhouseDay(branchId, await response.json(), date);
  }));
  return days.flat();
}

/** The argument their public script passes to AES.encrypt. A long literal here is what the scanner flagged. */
export function passphraseFromScript(source: string): string | null {
  const match = source.match(/AES\.encrypt\([^,]+,\s*"([^"]+)"\)/);
  return match?.[1] && match[1].length >= 16 ? match[1] : null;
}

export async function filmhousePageKey(fetchImpl: typeof fetch = fetch): Promise<string> {
  if (pageKey) return pageKey;
  const home = await fetchImpl(HOME, { headers: { accept: 'text/html' } });
  if (!home.ok) throw new Error(`filmhouse page ${home.status}`);
  const scripts = [...new Set([...(await home.text()).matchAll(/\/_next\/static\/chunks\/[^"']+\.js/g)].map((match) => match[0]))];
  for (let index = 0; index < scripts.length; index += 6) {
    const batch = await Promise.all(scripts.slice(index, index + 6).map(async (script) => {
      const response = await fetchImpl(new URL(script, HOME), { headers: { accept: 'application/javascript' } });
      return response.ok ? passphraseFromScript(await response.text()) : null;
    }));
    const found = batch.find((value): value is string => value !== null);
    if (found) {
      pageKey = found;
      return found;
    }
  }
  throw new Error('filmhouse schedule key was not on the public page');
}

function encrypt(value: unknown, password: string): string {
  const salt = randomBytes(8);
  const { key, iv } = evp(password, salt);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, body]).toString('base64');
}

function evp(password: string, salt: Buffer): { key: Buffer; iv: Buffer } {
  const passwordBuf = Buffer.from(password, 'utf8');
  let derived = Buffer.alloc(0);
  let block = Buffer.alloc(0);
  while (derived.length < 48) {
    block = createHash('md5').update(Buffer.concat([block, passwordBuf, salt])).digest();
    derived = Buffer.concat([derived, block]);
  }
  return { key: derived.subarray(0, 32), iv: derived.subarray(32, 48) };
}

function moviesOf(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return [];
  const movies = (data as { movies?: unknown }).movies;
  return Array.isArray(movies) ? movies.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object') : [];
}

function experiencesOf(movie: Record<string, unknown>): Record<string, unknown>[] {
  const experiences = movie.theater_experiences;
  return Array.isArray(experiences) ? experiences.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object') : [];
}

function showsOf(experience: Record<string, unknown>): Record<string, unknown>[] {
  const shows = experience.show_times;
  return Array.isArray(shows) ? shows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object') : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
