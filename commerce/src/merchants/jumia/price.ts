/** Naira text as a store prints it, to exact decimal text. Pure and testable. */

/** Optional naira sign or code, thousands groups or a plain run, up to two decimals. */
const NAIRA = /^\s*(?:₦|NGN)?\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?\s*$/i;

export function parseNaira(raw: string): string {
  if (typeof raw !== 'string') throw new RangeError('price must be text');
  const match = NAIRA.exec(raw);
  if (!match) throw new RangeError(`cannot read a naira amount from "${raw}"`);
  const whole = (match[1] ?? '').replaceAll(',', '');
  if (whole.length > 9) throw new RangeError('amount exceeds the accepted ceiling');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  if (Number(whole) === 0 && Number(fraction) === 0) throw new RangeError('amount must be positive');
  return `${whole}.${fraction}`;
}

/** Product id from a store URL, refusing anything that is not that store's own path. */
export function jumiaProductId(url: string, host: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, `https://${host}`);
  } catch {
    throw new RangeError('invalid product url');
  }
  if (!(parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))) {
    throw new RangeError('product url is not on the merchant host');
  }
  const match = /-(\d{6,})\.html$/.exec(parsed.pathname);
  if (!match) throw new RangeError('product url carries no sku');
  return match[1] as string;
}
