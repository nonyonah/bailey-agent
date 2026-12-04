/**
 * What we sell, stated by us rather than mirrored from a vendor.
 *
 * Reloadly will list its own operators and denominations, but which airtime values we
 * offer at what price is our product decision, and a catalogue we fetch at boot is a
 * catalogue that can change under a quote. So the SKUs come from configuration,
 * validated once at boot: a malformed entry stops the service rather than surfacing as
 * a person buying something we cannot price.
 */
import { parseMoney, type Currency } from '../core/money.ts';
import type { BillerKind, BillerSku } from './types.ts';

const KINDS: readonly BillerKind[] = ['airtime', 'data', 'tv'];
const CURRENCY: Currency = 'NGN';

function fail(index: number, message: string): never {
  throw new Error(`COMMERCE_BILLER_SKUS[${index}]: ${message}`);
}

/** Parses and validates the configured catalogue. Empty when nothing is configured. */
export function parseCatalogue(raw: string | undefined): readonly BillerSku[] {
  if (raw === undefined || raw.trim() === '') return [];
  let entries: unknown;
  try {
    entries = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('COMMERCE_BILLER_SKUS must be valid JSON');
  }
  if (!Array.isArray(entries)) throw new Error('COMMERCE_BILLER_SKUS must be a JSON array');

  const seen = new Set<string>();
  return entries.map((entry: unknown, index: number) => {
    if (!entry || typeof entry !== 'object') fail(index, 'must be an object');
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || row.id.trim() === '') fail(index, 'needs an id');
    if (seen.has(row.id)) fail(index, `duplicates the id ${row.id}`);
    seen.add(row.id);
    if (typeof row.kind !== 'string' || !KINDS.includes(row.kind as BillerKind)) {
      fail(index, `kind must be one of ${KINDS.join(', ')}`);
    }
    if (typeof row.network !== 'string' || row.network.trim() === '') fail(index, 'needs a network');
    if (typeof row.title !== 'string' || row.title.trim() === '') fail(index, 'needs a title');
    if (typeof row.serviceId !== 'string' || row.serviceId.trim() === '') fail(index, 'needs the provider serviceId');
    if (row.variationCode !== undefined && typeof row.variationCode !== 'string') {
      fail(index, 'variationCode must be a string when given');
    }
    if (row.account !== undefined && row.account !== 'phone' && row.account !== 'smartcard') {
      fail(index, 'account must be phone or smartcard');
    }
    if (typeof row.amount !== 'string') fail(index, 'amount must be decimal text, e.g. "1000.00"');
    // parseMoney refuses zero, negative and inexact values; the index is added here so
    // an operator reading the boot failure knows which row to fix.
    let amount;
    try {
      amount = parseMoney(row.amount, CURRENCY);
    } catch (error) {
      fail(index, `amount: ${(error as Error).message}`);
    }
    // A TV package is always a smartcard; airtime and data are always a phone. The
    // stated account wins when it is given, so a future biller with the other shape
    // does not need a new kind.
    const account = row.account ?? (row.kind === 'tv' ? 'smartcard' : 'phone');
    return {
      id: row.id,
      kind: row.kind as BillerKind,
      network: row.network.toLowerCase(),
      title: row.title,
      serviceId: row.serviceId,
      ...(typeof row.variationCode === 'string' && row.variationCode !== '' ? { variationCode: row.variationCode } : {}),
      account,
      amount,
    };
  });
}

export function catalogueFromEnv(env: NodeJS.ProcessEnv = process.env): readonly BillerSku[] {
  return parseCatalogue(env.COMMERCE_BILLER_SKUS);
}
