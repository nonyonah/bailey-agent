import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FlowButton,
  FlowButtons,
  FlowCard,
  FlowDone,
  FlowProblem,
} from "@/flow/parts";
import {
  amountText,
  toNumbers,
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
const GROUPS: Array<{ id: string; title: string; keys: LimitKey[]; lead: LimitKey | null; unit?: string }> = [
  { id: "move", title: "Move stablecoins", keys: ["send_usdc", "send_eth", "send_sol"], lead: "send_usdc" },
  { id: "buy", title: "Buy tokenized stocks", keys: ["buy_per_usd", "buy_weekly_usd"], lead: "buy_per_usd" },
];

/** Four words for what a field caps, in the words the card shows under it. */
const CAPTION: Partial<Record<LimitKey, string>> = {
  send_usdc: "Max per transfer",
  send_eth: "Max per transfer",
  send_sol: "Max per transfer",
  buy_per_usd: "Max per order",
  buy_weekly_usd: "Max per week",
};

function LimitInput({
  field,
  value,
  onChange,
  disabled,
}: {
  field: LimitFieldView;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  return (
    <label className="flow-field">
      <span className="flow-input-shell">
        {field.usd ? <span className="flow-unit">$</span> : null}
        <input
          className="flow-input"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(event) => {
            // What is typed is what is saved: the field holds a number, never a
            // formatted string that a second edit could append to.
            const next = event.target.value.replace(/[^0-9.]/g, "");
            onChange(next);
          }}
          aria-label={field.label}
        />
        <span className="flow-unit">{field.unit}</span>
      </span>
      <span className="flow-help" title={field.help}>
        {CAPTION[field.key] ?? field.label}
      </span>
    </label>
  );
}

export function LimitsPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [values, setValues] = useState<Record<LimitKey, string> | null>(null);
  const [saved, setSaved] = useState<PersonLimitsView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelled, setCancelled] = useState(false);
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
        const numbers = toNumbers(body.limits, body.fields);
        setValues(
          Object.fromEntries(
            body.fields.map((field) => [field.key, amountText(field, numbers[field.key])]),
          ) as Record<LimitKey, string>,
        );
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
      const response = await fetch("/limits", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          values,
        }),
      });
      const answer = (await response.json()) as { limits?: PersonLimitsView; message?: string };
      if (!response.ok || !answer.limits) {
        setProblem(answer.message ?? "Those numbers could not be saved.");
        return;
      }
      setSaved(answer.limits);
      const numbers = toNumbers(answer.limits, state.fields);
      setValues(
        Object.fromEntries(
          state.fields.map((field) => [field.key, amountText(field, numbers[field.key])]),
        ) as Record<LimitKey, string>,
      );
    } catch {
      setProblem("Bailey could not be reached, so nothing was saved.");
    } finally {
      setSaving(false);
    }
  }, [query, state, values]);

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
    return rest.length > 0 ? [...groups, { id: "other", title: "Also yours", keys: [], lead: null, fields: rest }] : groups;
  }, [state]);

  if (state.kind === "loading") {
    return (
      <div className="flow">
        <FlowCard title="Set agent limits" lede="Reading your numbers…" tall />
      </div>
    );
  }

  if (state.kind === "closed") {
    return (
      <div className="flow">
        <FlowCard title="This link is closed" lede={state.reason} tall />
      </div>
    );
  }

  if (saved) {
    const lead = state.fields.filter((field) => field.key === "send_usdc" || field.key === "buy_per_usd");
    return (
      <div className="flow">
        <FlowCard title="Limits saved" lede="Your agent answers to these from now on." tall>
          <FlowDone title="These are the numbers in force">
            {lead
              .map((field) => `${field.label}: ${field.usd ? "$" : ""}${values?.[field.key] ?? "0"} ${field.unit}`)
              .join(" · ")}
          </FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      </div>
    );
  }

  if (cancelled) {
    return (
      <div className="flow">
        <FlowCard title="Nothing changed" lede="Your limits are exactly what they were." tall>
          <FlowButtons>
            <FlowButton onClick={() => setCancelled(false)}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      </div>
    );
  }

  return (
    <div className="flow">
      <FlowCard
        title="Set agent limits"
        lede="Choose the maximum amount your agent can move or spend per transaction."
        tall
      >
        {problem ? <FlowProblem>{problem}</FlowProblem> : null}
        {grouped.map((group) => (
          <div className="flow-section" key={group.id}>
            <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
              {group.title}
            </h2>
            {group.fields
              .filter((field) => field.key === group.lead || group.lead === null)
              .map((field) => (
                <LimitInput
                  key={field.key}
                  field={field}
                  value={values?.[field.key] ?? "0"}
                  disabled={saving}
                  onChange={(next) =>
                    setValues((current) => (current ? { ...current, [field.key]: next } : current))
                  }
                />
              ))}
            {group.fields.filter((field) => field.key !== group.lead && group.lead !== null).length > 0 ? (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns:
                    group.fields.filter((field) => field.key !== group.lead).length > 1 ? "1fr 1fr" : "1fr",
                  gap: 12,
                  paddingTop: 4,
                }}
              >
                {group.fields
                  .filter((field) => field.key !== group.lead)
                  .map((field) => (
                    <LimitInput
                      key={field.key}
                      field={field}
                      value={values?.[field.key] ?? "0"}
                      disabled={saving}
                      onChange={(next) =>
                        setValues((current) => (current ? { ...current, [field.key]: next } : current))
                      }
                    />
                  ))}
              </div>
            ) : null}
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
    </div>
  );
}
