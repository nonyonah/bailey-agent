/**
 * Supermart's search, read from the catalogue its shop publishes for itself.
 *
 * The store runs on Shopify, so a query is answered by `suggest.json` — the same
 * JSON a shop's own header search box fetches, no HTML parsing and no browser. That
 * matters beyond speed: the store is reachable from a plain request, where the
 * Jumia catalogue answers a datacenter with a bot challenge.
 *
 * Prices are the shop's own decimal text in naira, so the amount here is exactly
 * what the product page says, and the item id is the handle the page uses.
 */
import { CommerceError } from '../../core/errors.ts';
import type { SearchResult } from '../../core/merchant.ts';
import { parseMoney } from '../../core/money.ts';

export const SUPERMART_ORIGIN = 'https://www.supermart.ng';
export const SUPERMART_MERCHANT = 'supermart';

/** The prefix that makes an item id route back to this store. */
export function supermartItemId(handle: string): string {
  return `${SUPERMART_MERCHANT}:${handle}`;
}

interface SuggestProduct {
  readonly title?: string;
  readonly url?: string;
  readonly price?: string;
  readonly image?: string;
  readonly handle?: string;
  readonly available?: boolean;
  readonly vendor?: string;
}

interface SuggestAnswer {
  readonly resources?: { readonly results?: { readonly products?: readonly SuggestProduct[] } };
}

/** A product link from the shop's own suggestion answer, made absolute. */
function absolute(url: string): string {
  if (/^https?:\/\//.test(url)) return url;
  return `${SUPERMART_ORIGIN}${url.startsWith('/') ? '' : '/'}${url}`;
}

/** The handle of a product, from the suggestion's own field or from its link. */
function handleOf(product: SuggestProduct): string {
  if (product.handle) return product.handle;
  const path = new URL(absolute(product.url ?? ''), SUPERMART_ORIGIN).pathname;
  return path.split('/').filter(Boolean).pop() ?? '';
}

export async function searchSupermart(
  query: string,
  limit = 10,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchResult> {
  const wanted = Math.min(Math.max(Math.trunc(limit) || 10, 1), 20);
  const url = new URL(`${SUPERMART_ORIGIN}/search/suggest.json`);
  url.searchParams.set('q', query);
  url.searchParams.set('resources[type]', 'product');
  url.searchParams.set('resources[limit]', String(wanted));

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new CommerceError('store_unavailable', `Supermart could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`);
  }
  if (!response.ok) {
    // A challenge is a refusal, not a missing page: say which one it was.
    const challenged = response.headers.get('cf-mitigated') !== null || response.status === 403 || response.status === 429;
    throw new CommerceError(
      challenged ? 'merchant_blocked' : 'store_unavailable',
      challenged ? 'Supermart answered with a bot challenge instead of a catalogue' : `Supermart answered HTTP ${response.status}`,
    );
  }

  let answer: SuggestAnswer;
  try {
    answer = (await response.json()) as SuggestAnswer;
  } catch {
    throw new CommerceError('store_unavailable', 'Supermart answered something that was not its catalogue');
  }

  const products = answer.resources?.results?.products ?? [];
  const items = products
    .map((product) => {
      const handle = handleOf(product);
      const title = (product.title ?? '').trim();
      const price = (product.price ?? '').trim();
      if (!handle || !title || price === '') return null;
      let money: ReturnType<typeof parseMoney>;
      try {
        money = parseMoney(price, 'NGN');
      } catch {
        // A variant range ("from 18000.00") is not a price; skip it rather than guess.
        return null;
      }
      return {
        id: supermartItemId(handle),
        merchant: SUPERMART_MERCHANT,
        title,
        price: money,
        image: product.image ?? '',
        url: absolute(product.url ?? `/products/${handle}`),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .slice(0, wanted);

  return { items, cached: false };
}
