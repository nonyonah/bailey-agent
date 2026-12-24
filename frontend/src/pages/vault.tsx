import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FlowButton,
  FlowButtons,
  FlowCard,
  FlowDetail,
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
} from "@/lib/limits";
import { brandName, expiryText, type VaultPageData } from "@/lib/vault";

/**
 * The card vault page: the card a person stored with their passkey, and the
 * limits Bailey answers to, in one place and told apart.
 *
 * The card's own budget belongs to the vault that holds the card, set on the
 * vault's side: with auto approval off, every charge waits for the person's
 * passkey there, so a second limit here would only be a number nobody enforces.
 * What is left on this page is what Bailey itself answers to — the wallet's
 * transfers and stock buys.
 */
type State =
  | { kind: "loading" }
  | { kind: "closed"; reason: string }
  | { kind: "ready"; data: VaultPageData };

const GROUPS: Array<{ id: string; title: string; keys: LimitKey[] }> = [
  { id: "move", title: "Move stablecoins", keys: ["send_usdc"] },
  { id: "shop", title: "Shop in stores", keys: ["shop_per_order"] },
  { id: "buy", title: "Buy tokenized stocks", keys: ["buy_per_usd", "buy_weekly_usd"] },
];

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
  caption,
}: {
  field: { label: string; usd: boolean; unit: string; help: string };
  value: string;
  currency: DisplayCurrency;
  onChange: (next: string) => void;
  disabled: boolean;
  caption: string;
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
            const next = cleanMoney(event.target.value);
            setDraft(next);
            onChange(next);
          }}
          aria-label={field.label}
        />
        <span className="flow-unit">{currency}</span>
      </span>
      <span className="flow-help" title={field.help}>
        {caption}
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

export function VaultPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [values, setValues] = useState<Record<LimitKey, string> | null>(null);
  const [saved, setSaved] = useState<{ lead: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [currency, setCurrency] = useState<DisplayCurrency>("NGN");
  const [rate, setRate] = useState(1);
  const [dirty, setDirty] = useState<ReadonlySet<LimitKey>>(new Set());
  const dismiss = useCallback(() => setCancelled(true), []);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Your card vault";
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
        const response = await fetch(`/vault/data${query}`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as VaultPageData & { message?: string };
        if (!live) return;
        if (!response.ok) {
          setState({ kind: "closed", reason: body.message ?? "This link no longer opens." });
          return;
        }
        setState({ kind: "ready", data: body });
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

  const signedFields = useCallback(() => {
    const params = new URLSearchParams(query);
    return { u: params.get("u"), until: params.get("until"), sig: params.get("sig") };
  }, [query]);

  const save = useCallback(async () => {
    if (state.kind !== "ready" || !values) return;
    const data = state.data;
    setSaving(true);
    setProblem(null);
    try {
      // Only what was typed is sent, in the currency on screen; the fields left
      // alone keep the number they already had.
      const typed = Object.fromEntries([...dirty].map((key) => [key, values[key]]));
      const response = await fetch("/vault", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ...signedFields(), values: typed, currency }),
      });
      const answer = (await response.json()) as {
        saved?: boolean;
        limits?: VaultPageData["limits"];
        fields?: LimitFieldView[];
        currency?: DisplayCurrency;
        fx_rate?: number;
        message?: string;
      };
      if (!response.ok || !answer.saved) {
        setProblem(answer.message ?? "Those numbers could not be saved.");
        return;
      }
      const fields = answer.fields ?? data.fields;
      const shownCurrency = answer.currency ?? currency;
      const next = answer.limits ? toNumbers(answer.limits, fields) : toNumbers(data.limits, fields);
      const nextValues = Object.fromEntries(
        fields.map((field) => [field.key, amountText(next[field.key])]),
      ) as Record<LimitKey, string>;
      if (answer.limits) {
        setValues(nextValues);
        setCurrency(shownCurrency);
        if (answer.fx_rate) setRate(answer.fx_rate);
        setState({ kind: "ready", data: { ...data, limits: answer.limits, fields } });
        setDirty(new Set());
      }
      const lead = LEAD
        .map((key) => fields.find((field) => field.key === key))
        .filter((field): field is LimitFieldView => field !== undefined)
        .map((field) => `${field.label}: ${currencySymbol(shownCurrency)}${groupDigits(nextValues[field.key])} ${shownCurrency}`)
        .join(" · ");
      setSaved({ lead });
    } catch {
      setProblem("Bailey could not be reached, so nothing was saved.");
    } finally {
      setSaving(false);
    }
  }, [state, values, signedFields, dirty, currency]);

  const addCard = useCallback(async () => {
    setAdding(true);
    setProblem(null);
    try {
      const response = await fetch("/vault/session", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(signedFields()),
      });
      const answer = (await response.json()) as { url?: string; message?: string };
      if (!response.ok || !answer.url) {
        setProblem(answer.message ?? "A card link could not be made. Try again in a moment.");
        setAdding(false);
        return;
      }
      window.location.assign(answer.url);
    } catch {
      setProblem("Bailey could not be reached. Try again in a moment.");
      setAdding(false);
    }
  }, [signedFields]);

  const grouped = useMemo(() => {
    if (state.kind !== "ready") return [];
    const known = new Set<LimitKey>(GROUPS.flatMap((group) => group.keys));
    const groups = GROUPS.map((group) => ({
      ...group,
      fields: group.keys
        .map((key) => state.data.fields.find((field) => field.key === key))
        .filter((field): field is LimitFieldView => field !== undefined),
    })).filter((group) => group.fields.length > 0);
    const rest = state.data.fields.filter((field) => !known.has(field.key));
    return rest.length > 0 ? [...groups, { id: "other", title: "Also yours", keys: [] as LimitKey[], fields: rest }] : groups;
  }, [state]);

  if (state.kind === "loading" || state.kind === "closed") {
    return (
      <FlowShell dismissible={false} onDismiss={() => setCancelled(true)}>
        <FlowCard
          title={state.kind === "closed" ? "This link is closed" : "Your card vault"}
          lede={state.kind === "closed" ? state.reason : "Reading your card and limits…"}
          tall
        />
      </FlowShell>
    );
  }

  const { card } = state.data;

  if (saved) {
    return (
      <FlowShell dismissible={false} onDismiss={() => undefined}>
        <FlowCard title="Saved" lede="Your card and your limits answer to these from now on." tall>
          <FlowDone title="These are the numbers in force">
            {saved.lead}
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
        <FlowCard title="Nothing changed" lede="Your card and limits are exactly what they were." tall>
          <FlowButtons>
            <FlowButton onClick={() => setCancelled(false)}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      </FlowShell>
    );
  }

  return (
    <FlowShell dismissible={!saving && !adding} onDismiss={dismiss}>
      <FlowCard
        title="Your card vault"
        lede="The card you stored, and the limits Bailey answers to."
        tall
      >
        {problem ? <FlowProblem>{problem}</FlowProblem> : null}

        <div className="flow-section">
          <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
            Your card
          </h2>
          {card.linked ? (
            card.cards.length > 0 ? (
              <FlowDetail>
                {card.cards.map((stored) => (
                  <div className="flow-detail-row" key={`${stored.brand}-${stored.last4}`}>
                    <span>
                      {brandName(stored.brand)} •••• {stored.last4}
                      {expiryText(stored) ? ` · ${expiryText(stored)}` : ""}
                    </span>
                    <span className="flow-detail-value">In the vault</span>
                  </div>
                ))}
              </FlowDetail>
            ) : (
              <p className="flow-help">
                A card is stored in your vault with your passkey. Bailey never sees the number.
              </p>
            )
          ) : (
            <>
              <p className="flow-help">
                No card is stored yet. Add one once with your passkey on your vault's page; Bailey never
                sees the number.
              </p>
              <FlowButtons>
                <FlowButton busy={adding} onClick={() => void addCard()}>
                  Add a card
                </FlowButton>
              </FlowButtons>
            </>
          )}
          {card.note ? <p className="flow-help">{card.note}</p> : null}
        </div>

        <div className="flow-section">
          <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
            Bailey limits
          </h2>
          <p className="flow-help">
            What your own wallet may move, what a shopping order may cost and what stock buys may
            spend. You set these; Bailey enforces them.
          </p>
        </div>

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
                caption={CAPTION[field.key] ?? field.label}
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

        <div className="flow-detail">
          <div className="flow-section">
            <span className="flow-label">Your card</span>
            <p className="flow-help" style={{ color: "var(--flow-ink)" }}>
              Your card vault holds it and authorises it, and the card's own budget is set there.
              With auto approval off, every purchase waits for your passkey.
            </p>
          </div>
          <div className="flow-section">
            <span className="flow-label">Bailey's own limits</span>
            <p className="flow-help" style={{ color: "var(--flow-ink)" }}>
              They bound your own Bailey wallet: a USDC transfer, a shopping order, and tokenized stock
              buys. They never cap your card.
            </p>
          </div>
        </div>

        <FlowButtons>
          <FlowButton busy={saving} onClick={() => void save()}>
            Save limits
          </FlowButton>
          <FlowButton variant="danger" disabled={saving || adding} onClick={() => setCancelled(true)}>
            Cancel
          </FlowButton>
        </FlowButtons>
        <p className="flow-foot">
          Neither stands in for the other: a card purchase is judged by the vault, a wallet send or a
          stock buy by Bailey.
        </p>
      </FlowCard>
    </FlowShell>
  );
}
