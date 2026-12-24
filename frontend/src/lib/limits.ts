/** What the limits API answers with, and how a number becomes the text a person reads. */

/** The money a person reads their limits in; the API converts every number to it. */
export type DisplayCurrency = "NGN" | "USD";

export interface PersonLimitsView {
  buy_per_usd: string;
  buy_weekly_usd: string;
  send_usdc: string;
  shop_per_order: string;
  send_eth: string;
  send_sol: string;
  currency: DisplayCurrency;
  updated_at: number | null;
}

export type LimitKey = keyof Omit<PersonLimitsView, "updated_at" | "currency">;

export interface LimitFieldView {
  key: LimitKey;
  label: string;
  help: string;
  floor: string;
  ceiling: string;
  step: string;
  unit: string;
  usd: boolean;
}

export interface LimitsData {
  limits: PersonLimitsView;
  fields: LimitFieldView[];
  currency: DisplayCurrency;
  /** Naira per dollar the numbers were converted at. */
  fx_rate: number;
}

/** The mark a currency is written with. */
export function currencySymbol(currency: DisplayCurrency): string {
  return currency === "USD" ? "$" : "₦";
}

/** A money string with its thousands grouped, as a person reads it: 50,000.00. */
export function grouped(text: string): string {
  const dot = text.indexOf(".");
  const whole = dot === -1 ? text : text.slice(0, dot);
  const rest = dot === -1 ? "" : text.slice(dot);
  const sign = whole.startsWith("-") ? "-" : "";
  const digits = sign === "" ? whole : whole.slice(1);
  const commas = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${commas}${rest === "." ? "" : rest}`;
}

/** What is typed in a money field: digits, one dot, and at most two decimals. */
export function cleanMoney(raw: string): string {
  const digits = raw.replace(/[^0-9.]/g, "");
  const dot = digits.indexOf(".");
  if (dot === -1) return digits;
  const whole = digits.slice(0, dot);
  const decimals = digits.slice(dot + 1).replace(/\./g, "").slice(0, 2);
  return `${whole === "" ? "0" : whole}.${decimals}`;
}

/** The editable form of a money string: a whole amount loses its trailing .00. */
export function editableMoney(text: string): string {
  return text.endsWith(".00") ? text.slice(0, -3) : text;
}

/** The same numbers in the other currency, at the day's rate. */
export function convertValues(
  values: Record<LimitKey, string>,
  from: DisplayCurrency,
  to: DisplayCurrency,
  rate: number,
): Record<LimitKey, string> {
  if (from === to || !(rate > 0)) return values;
  const out = {} as Record<LimitKey, string>;
  for (const key of Object.keys(values) as LimitKey[]) {
    const text = values[key];
    const amount = Number(text);
    if (text === "" || !Number.isFinite(amount)) {
      out[key] = text;
      continue;
    }
    out[key] = (to === "NGN" ? amount * rate : amount / rate).toFixed(2);
  }
  return out;
}

/** The rate as a person reads it: 1,397.54. */
export function rateText(rate: number): string {
  return grouped(rate.toFixed(2));
}

/** A limit's number as the text the API expects: two decimals, always. */
export function amountText(value: number): string {
  return value.toFixed(2);
}

export function toNumbers(limits: PersonLimitsView, fields: LimitFieldView[]): Record<LimitKey, number> {
  const out = {} as Record<LimitKey, number>;
  for (const field of fields) out[field.key] = Number(limits[field.key]);
  return out;
}

/** A percentage along the track, for the fine end-of-range captions. */
export function fraction(field: LimitFieldView, value: number): number {
  const floor = Number(field.floor);
  const ceiling = Number(field.ceiling);
  if (!(ceiling > floor)) return 0;
  return Math.min(1, Math.max(0, (value - floor) / (ceiling - floor)));
}
