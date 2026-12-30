/**
 * Several discovery shelves behind one catalogue call.
 *
 * Channel3 and Shopify's Global Catalog both find products and return
 * `crossmint:<url>` items, so the Crossmint adapter's catalogue can ask both at
 * once and merge what they find. One shelf failing never hides the other's
 * results; the same store link found twice is listed once.
 */
import type { MerchantContext, SearchInput, SearchItem, SearchResult } from '../core/merchant.ts';
import { CommerceError } from '../core/errors.ts';

export type CatalogueSource = (input: SearchInput, context: MerchantContext) => Promise<SearchResult>;

export function combinedCatalogue(sources: readonly CatalogueSource[]): CatalogueSource {
  return async (input, context) => {
    const settled = await Promise.allSettled(sources.map((source) => source(input, context)));
    const answered = settled
      .filter((entry): entry is PromiseFulfilledResult<SearchResult> => entry.status === 'fulfilled')
      .map((entry) => entry.value);
    if (answered.length === 0) {
      const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
      throw failed?.reason instanceof Error
        ? failed.reason
        : new CommerceError('store_unavailable', 'no discovery shelf answered');
    }
    const seen = new Set<string>();
    const items: SearchItem[] = [];
    for (const result of answered) {
      for (const item of result.items) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        items.push(item);
      }
    }
    const limit = Math.min(Math.max(input.limit || 10, 1), 30);
    const kept = items.slice(0, limit);
    const notes = answered
      .map((result) => result.note?.trim() ?? '')
      .filter((note) => note !== '');
    return {
      items: kept,
      cached: answered.every((result) => result.cached),
      ...(kept.length === 0
        ? {
            note:
              notes[0] ??
              'Nothing on the global shelf matched in a price Bailey can quote; try a product word the store would use, or a different store.',
          }
        : notes.length > 0
          ? { note: notes.join(' ') }
          : {}),
    };
  };
}
