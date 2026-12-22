/** What the vault page reads: the stored card, the vault's cap on it, and Bailey's limits. */
import type { DisplayCurrency, LimitFieldView, PersonLimitsView } from "@/lib/limits";

export interface StoredCardView {
  brand: string;
  last4: string;
  expiry_month: number | null;
  expiry_year: number | null;
}

/** The one number a person sets on their card: what the vault will let it spend in a day. */
export interface CardLimitFieldView {
  key: "card_per_day";
  label: string;
  help: string;
  floor: string;
  ceiling: string;
  step: string;
  unit: string;
  usd: boolean;
}

export interface VaultPageData {
  card: {
    linked: boolean;
    test_mode: boolean;
    cards: StoredCardView[];
    note: string | null;
  };
  card_limit: {
    per_day: string;
    source: "saved" | "default";
    summary: string | null;
    attached: boolean;
    updated_at: number | null;
    field: CardLimitFieldView;
  };
  limits: PersonLimitsView;
  fields: LimitFieldView[];
  currency: DisplayCurrency;
  /** Naira per dollar the limits were converted at. */
  fx_rate: number;
  note: string;
}

/** "visa" reads "Visa", "mastercard" reads "Mastercard". */
export function brandName(brand: string): string {
  if (brand === "") return "Card";
  return brand.charAt(0).toUpperCase() + brand.slice(1);
}

export function expiryText(card: StoredCardView): string | null {
  if (card.expiry_month === null || card.expiry_year === null) return null;
  return `${String(card.expiry_month).padStart(2, "0")}/${String(card.expiry_year).slice(-2)}`;
}
