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
  toNumbers,
  type LimitFieldView,
  type LimitKey,
} from "@/lib/limits";
import {
  brandName,
  expiryText,
  type CardLimitFieldView,
  type VaultPageData,
} from "@/lib/vault";

/**
 * The card vault page: the card a person stored with their passkey, the limit the
 * vault puts on it, and the limits Bailey answers to, in one place and told apart.
 *
 * The two sets of numbers are not the same kind of thing, and the page says so:
 * the card limit is what Agentcard will authorise on the card, the Bailey limits
 * are what the person's own wallet may move and what stock buys may spend.
 */
type State =
  | { kind: "loading" }
  | { kind: "closed"; reason: string }
  | { kind: "ready"; data: VaultPageData };

const GROUPS: Array<{ id: string; title: string; keys: LimitKey[] }> = [
  { id: "move", title: "Move stablecoins", keys: ["send_usdc"] },
  { id: "buy", title: "Buy tokenized stocks", keys: ["buy_per_usd", "buy_weekly_usd"] },
];

const CAPTION: Partial<Record<LimitKey, string>> = {
  send_usdc: "Max per transfer",
  buy_per_usd: "Max per order",
  buy_weekly_usd: "Max per week",
};

function LimitInput({
  field,
  value,
  onChange,
  disabled,
  caption,
}: {
  field: { label: string; usd: boolean; unit: string; help: string };
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  caption: string;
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
          onChange={(event) => onChange(event.target.value.replace(/[^0-9.]/g, ""))}
          aria-label={field.label}
        />
        <span className="flow-unit">{field.unit}</span>
      </span>
      <span className="flow-help" title={field.help}>
        {caption}
      </span>
    </label>
  );
}

export function VaultPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [values, setValues] = useState<Record<LimitKey, string> | null>(null);
  const [cardLimit, setCardLimit] = useState("");
  const [saved, setSaved] = useState<{ cardDay: string | null; lead: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [cancelled, setCancelled] = useState(false);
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
        const numbers = toNumbers(body.limits, body.fields);
        setValues(
          Object.fromEntries(
            body.fields.map((field) => [field.key, amountText(field, numbers[field.key])]),
          ) as Record<LimitKey, string>,
        );
        setCardLimit(Number(body.card_limit.per_day).toFixed(2));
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
      const linked = data.card.linked;
      const response = await fetch("/vault", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          ...signedFields(),
          values,
          ...(linked ? { card_limit: { per_day: cardLimit } } : {}),
        }),
      });
      const answer = (await response.json()) as {
        saved?: boolean;
        limits?: VaultPageData["limits"];
        card_limit?: { per_day: string };
        message?: string;
      };
      if (!response.ok || !answer.saved) {
        setProblem(answer.message ?? "Those numbers could not be saved.");
        return;
      }
      const next = answer.limits ? toNumbers(answer.limits, data.fields) : toNumbers(data.limits, data.fields);
      const nextValues = Object.fromEntries(
        data.fields.map((field) => [field.key, amountText(field, next[field.key])]),
      ) as Record<LimitKey, string>;
      if (answer.limits) setValues(nextValues);
      const perDay = answer.card_limit?.per_day ?? null;
      if (perDay) setCardLimit(Number(perDay).toFixed(2));
      const lead = data.fields
        .filter((field) => field.key === "send_usdc" || field.key === "buy_per_usd")
        .map((field) => `${field.label}: $${nextValues[field.key]} ${field.unit}`)
        .join(" · ");
      setSaved({ cardDay: perDay, lead });
    } catch {
      setProblem("Bailey could not be reached, so nothing was saved.");
    } finally {
      setSaving(false);
    }
  }, [state, values, cardLimit, signedFields]);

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

  const { card, card_limit: limit } = state.data;
  const limitField: CardLimitFieldView = limit.field;

  if (saved) {
    return (
      <FlowShell dismissible={false} onDismiss={() => undefined}>
        <FlowCard title="Saved" lede="Your card and your limits answer to these from now on." tall>
          <FlowDone title="These are the numbers in force">
            {[saved.cardDay ? `Card: $${saved.cardDay} a day` : "", saved.lead].filter((part) => part !== "").join(" · ")}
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
    <FlowShell dismissible={!saving && !adding} onDismiss={() => setCancelled(true)}>
      <FlowCard
        title="Your card vault"
        lede="The card you stored, what the vault lets it spend, and the limits Bailey answers to."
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
                No card is stored yet. Add one once with your passkey on Agentcard's page; Bailey never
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
            Card limit
          </h2>
          <p className="flow-help">{limitField.help}</p>
          <LimitInput
            field={limitField}
            value={cardLimit}
            disabled={saving || !card.linked}
            caption="Max per day on your card"
            onChange={setCardLimit}
          />
          {limit.summary ? <p className="flow-help">Agentcard's rule: {limit.summary}</p> : null}
          {!card.linked ? (
            <p className="flow-help">The limit applies to the card you add to the vault.</p>
          ) : null}
        </div>

        <div className="flow-section">
          <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
            Bailey limits
          </h2>
          <p className="flow-help">
            What your own wallet may move and what stock buys may spend. You set these; Bailey enforces
            them.
          </p>
        </div>

        {grouped.map((group) => (
          <div className="flow-section" key={group.id}>
            <h2 className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
              {group.title}
            </h2>
            {group.fields.map((field) => (
              <LimitInput
                key={field.key}
                field={field}
                caption={CAPTION[field.key] ?? field.label}
                value={values?.[field.key] ?? "0"}
                disabled={saving}
                onChange={(next) =>
                  setValues((current) => (current ? { ...current, [field.key]: next } : current))
                }
              />
            ))}
          </div>
        ))}

        <div className="flow-detail">
          <div className="flow-section">
            <span className="flow-label">Your card</span>
            <p className="flow-help" style={{ color: "var(--flow-ink)" }}>
              Agentcard holds it and authorises it. It refuses any purchase above the card limit, and
              your passkey at the vault approves each purchase.
            </p>
          </div>
          <div className="flow-section">
            <span className="flow-label">Bailey's own limits</span>
            <p className="flow-help" style={{ color: "var(--flow-ink)" }}>
              They bound your own Bailey wallet: a USDC transfer, and tokenized stock buys. They never
              cap your card, and the card's limit never caps your wallet.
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
          Neither stands in for the other: a card purchase is judged by Agentcard, a wallet send or a
          stock buy by Bailey.
        </p>
      </FlowCard>
    </FlowShell>
  );
}
