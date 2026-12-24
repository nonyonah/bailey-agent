import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FlowButton,
  FlowButtons,
  FlowCard,
  FlowDone,
  FlowProblem,
} from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import {
  amountText,
  cleanMoney,
  convertValues,
  currencySymbol,
  editableMoney,
  grouped as groupDigits,
  rateText,
  toNumbers,
  type DisplayCurrency,
  type LimitFieldView,
  type LimitKey,
  type LimitsData,
  type PersonLimitsView,
} from "@/lib/limits";

/**
 * The numbers a person sets on their own agent, in the two groups they think in:
 * what it may move, and what it may buy. Every field the API offers is here —
 * nothing is hidden from the person whose limits these are.
 */
type State =
  | { kind: "loading" }
  | { kind: "closed"; reason: string }
  | { kind: "ready"; fields: LimitFieldView[]; updatedAt: number | null };

/** Which section a key belongs to, in the order the sections are shown. */
const GROUPS: Array<{ id: string; title: string; keys: LimitKey[] }> = [
  { id: "move", title: "Move stablecoins", keys: ["send_usdc"] },
  { id: "shop", title: "Shop in stores", keys: ["shop_per_order"] },
  { id: "buy", title: "Buy tokenized stocks", keys: ["buy_per_usd", "buy_weekly_usd"] },
];

/** Four words for what a field caps, in the words the card shows under it. */
const CAPTION: Partial<Record<LimitKey, string>> = {
  send_usdc: "Max per transfer",
  shop_per_order: "Max per order",
  buy_per_usd: "Max per order",
  buy_weekly_usd: "Max per week",
};

/** The numbers the saved card repeats, in the order the page shows them. */
const LEAD: LimitKey[] = ["send_usdc", "shop_per_order", "buy_per_usd"];

function LimitInput({
  field,
  value,
  currency,
  onChange,
  disabled,
}: {
  field: LimitFieldView;
  value: string;
  currency: DisplayCurrency;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  // While the field is being edited it shows plain digits, so a cursor lands where
  // it was tapped and a delete removes one digit; at rest it is grouped and to two
  // decimals, as a statement reads it.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="flow-field">
      <span className="flow-input-shell">
        <span className="flow-unit">{currencySymbol(currency)}</span>
        <input
          className="flow-input"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={draft ?? groupDigits(value)}
          disabled={disabled}
          onFocus={() => setDraft(editableMoney(value))}
          onBlur={() => {
            setDraft(null);
            // At rest a field reads as money: two decimals, no half-typed dot.
            const amount = Number(value);
            if (value !== "" && Number.isFinite(amount)) {
              const fixed = amount.toFixed(2);
              if (fixed !== value) onChange(fixed);
            }
          }}
          onChange={(event) => {
            // What is typed is what is saved: the field holds a number, never a
            // formatted string that a second edit could append to.
            const next = cleanMoney(event.target.value);
            setDraft(next);
            onChange(next);
          }}
          aria-label={field.label}
        />
        <span className="flow-unit">{currency}</span>
      </span>
      <span className="flow-help" title={field.help}>
        {CAPTION[field.key] ?? field.label}
      </span>
    </label>
  );
}

/** The switch that decides which money every limit is shown in. */
function CurrencySwitch({
  currency,
  rate,
  disabled,
  onChange,
}: {
  currency: DisplayCurrency;
  rate: number;
  disabled: boolean;
  onChange: (next: DisplayCurrency) => void;
}) {
  return (
    <div className="flow-section">
      <div className="flow-currency">
        <span className="flow-label">Show amounts in</span>
        <div className="flow-segment" role="group" aria-label="Currency">
          {(["NGN", "USD"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={currency === option}
              disabled={disabled}
              onClick={() => onChange(option)}
            >
              {option}
            </button>
          ))}
        </div>
      </div>
      <p className="flow-help">Converted at ₦{rateText(rate)} per dollar.</p>
    </div>
  );
}

export function LimitsPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [values, setValues] = useState<Record<LimitKey, string> | null>(null);
  const [saved, setSaved] = useState<PersonLimitsView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [currency, setCurrency] = useState<DisplayCurrency>("NGN");
  const [rate, setRate] = useState(1);
  const [dirty, setDirty] = useState<ReadonlySet<LimitKey>>(new Set());
  const dismiss = useCallback(() => setCancelled(true), []);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Set agent limits";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const response = await fetch(`/limits/data${query}`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as LimitsData & { message?: string };
        if (!live) return;
        if (!response.ok) {
          setState({ kind: "closed", reason: body.message ?? "This link no longer opens." });
          return;
        }
        setState({ kind: "ready", fields: body.fields, updatedAt: body.limits.updated_at });
        setCurrency(body.currency);
        setRate(body.fx_rate);
        const numbers = toNumbers(body.limits, body.fields);
        setValues(
          Object.fromEntries(
            body.fields.map((field) => [field.key, amountText(numbers[field.key])]),
          ) as Record<LimitKey, string>,
        );
        setDirty(new Set());
      } catch {
        if (live) setState({ kind: "closed", reason: "Bailey could not be reached. Try again in a moment." });
      }
    })();
    return () => {
      live = false;
    };
  }, [query]);

  const save = useCallback(async () => {
    if (state.kind !== "ready" || !values) return;
    setSaving(true);
    setProblem(null);
    try {
      const params = new URLSearchParams(query);
      // Only what was typed is sent, in the currency on screen; the fields left
      // alone keep the number they already had, so switching currency and saving
      // never nudges a limit by a rounding cent.
      const typed = Object.fromEntries([...dirty].map((key) => [key, values[key]]));
      const response = await fetch("/limits", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          values: typed,
          currency,
        }),
      });
      const answer = (await response.json()) as Partial<LimitsData> & { message?: string };
      if (!response.ok || !answer.limits || !answer.fields || !answer.currency || !answer.fx_rate) {
        setProblem(answer.message ?? "Those numbers could not be saved.");
        return;
      }
      setSaved(answer.limits);
      setState({ kind: "ready", fields: answer.fields, updatedAt: answer.limits.updated_at });
      setCurrency(answer.currency);
      setRate(answer.fx_rate);
      const numbers = toNumbers(answer.limits, answer.fields);
      setValues(
        Object.fromEntries(
          answer.fields.map((field) => [field.key, amountText(numbers[field.key])]),
        ) as Record<LimitKey, string>,
      );
      setDirty(new Set());
    } catch {
      setProblem("Bailey could not be reached, so nothing was saved.");
    } finally {
      setSaving(false);
    }
  }, [query, state, values, dirty, currency]);

  const grouped = useMemo(() => {
    if (state.kind !== "ready") return [];
    const known = new Set<LimitKey>(GROUPS.flatMap((group) => group.keys));
    const groups = GROUPS.map((group) => ({
      ...group,
      fields: group.keys
        .map((key) => state.fields.find((field) => field.key === key))
        .filter((field): field is LimitFieldView => field !== undefined),
    })).filter((group) => group.fields.length > 0);
    const rest = state.fields.filter((field) => !known.has(field.key));
    return rest.length > 0 ? [...groups, { id: "other", title: "Also yours", keys: [] as LimitKey[], fields: rest }] : groups;
  }, [state]);

  if (state.kind === "loading" || state.kind === "closed") {
    return (
      <FlowShell dismissible={false} onDismiss={() => setCancelled(true)}>
        <FlowCard
          title={state.kind === "closed" ? "This link is closed" : "Set agent limits"}
          lede={state.kind === "closed" ? state.reason : "Reading your numbers…"}
          tall
        />
      </FlowShell>
    );
  }

  if (saved) {
    const lead = LEAD
      .map((key) => state.fields.find((field) => field.key === key))
      .filter((field): field is LimitFieldView => field !== undefined);
    return (
      <FlowShell dismissible={false} onDismiss={() => undefined}>
        <FlowCard title="Limits saved" lede="Your agent answers to these from now on." tall>
          <FlowDone title="These are the numbers in force">
            {lead
              .map((field) => `${field.label}: ${currencySymbol(currency)}${groupDigits(values?.[field.key] ?? "0")} ${currency}`)
              .join(" · ")}
          </FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      </FlowShell>
    );
  }

  if (cancelled) {
    return (
      <FlowShell dismissible={false} onDismiss={() => undefined}>
        <FlowCard title="Nothing changed" lede="Your limits are exactly what they were." tall>
          <FlowButtons>
            <FlowButton onClick={() => setCancelled(false)}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      </FlowShell>
    );
  }

  return (
    <FlowShell dismissible={!saving} onDismiss={dismiss}>
      <FlowCard
        title="Set agent limits"
        lede="Choose the maximum amount your agent can move or spend per transaction."
        tall
      >
        {problem ? <FlowProblem>{problem}</FlowProblem> : null}
        <CurrencySwitch
          currency={currency}
          rate={rate}
          disabled={saving}
          onChange={(next) => {
            if (next === currency) return;
            setValues((current) => (current ? convertValues(current, currency, next, rate) : current));
            setCurrency(next);
          }}
        />
        {grouped.map((group) => (
          <div className="flow-section" key={group.id}>
            <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
              {group.title}
            </h2>
            {group.fields.map((field) => (
              <LimitInput
                key={field.key}
                field={field}
                currency={currency}
                value={values?.[field.key] ?? "0"}
                disabled={saving}
                onChange={(next) => {
                  setValues((current) => (current ? { ...current, [field.key]: next } : current));
                  setDirty((current) => new Set(current).add(field.key));
                }}
              />
            ))}
          </div>
        ))}
        <FlowButtons>
          <FlowButton busy={saving} onClick={() => void save()}>
            Save limits
          </FlowButton>
          <FlowButton variant="danger" disabled={saving} onClick={() => setCancelled(true)}>
            Cancel
          </FlowButton>
        </FlowButtons>
        <p className="flow-foot">
          Anything above these is refused with the number it hit. Bailey cannot raise them for you.
        </p>
      </FlowCard>
    </FlowShell>
  );
}
