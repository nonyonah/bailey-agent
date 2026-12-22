/** What the limits API answers with, and how a slider's number becomes text. */

export interface PersonLimitsView {
  buy_per_usd: string;
  buy_weekly_usd: string;
  send_usdc: string;
  shop_per_order: string;
  send_eth: string;
  send_sol: string;
  updated_at: number | null;
}

export type LimitKey = keyof Omit<PersonLimitsView, "updated_at">;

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
}

/** How many decimal places a slider step carries, so a value never shows noise. */
function places(step: string): number {
  const dot = step.indexOf(".");
  return dot === -1 ? 0 : step.length - dot - 1;
}

/** The slider's number as the text the API expects. */
export function amountText(field: LimitFieldView, value: number): string {
  const width = field.usd ? 2 : Math.min(places(field.step), 3);
  return value.toFixed(width);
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
