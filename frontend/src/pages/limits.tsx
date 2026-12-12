import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Slider } from "@/components/ui/slider";
import {
  amountText,
  toNumbers,
  type LimitKey,
  type LimitFieldView,
  type LimitsData,
  type PersonLimitsView,
} from "@/lib/limits";

type State =
  | { kind: "loading" }
  | { kind: "closed"; reason: string }
  | { kind: "ready"; fields: LimitFieldView[]; updatedAt: number | null };

function Mark() {
  return (
    <span className="relative size-[22px] overflow-hidden rounded-[6px] bg-[color:var(--ring)]" aria-hidden="true">
      <span className="absolute inset-[5px] rotate-[-45deg] rounded-[2px] border-[1.5px] border-[color:var(--background)] border-r-transparent border-b-transparent" />
    </span>
  );
}

function SliderField({
  field,
  value,
  onChange,
}: {
  field: LimitFieldView;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field className="gap-3 border-b border-[color:var(--border)] py-6 last:border-b-0 last:pb-1">
      <div className="flex w-full items-baseline justify-between gap-4">
        <FieldLabel>{field.label}</FieldLabel>
        <span className="type-value text-[0.9375rem] text-[color:var(--foreground)]">
          {amountText(field, value)}
          <span className="ml-1.5 text-[0.8125rem] font-normal text-[color:var(--muted-foreground)]">{field.unit}</span>
        </span>
      </div>
      <FieldDescription className="max-w-[48ch] text-[0.9375rem] text-[color:var(--muted-foreground)]">
        {field.help}
      </FieldDescription>
      <Slider
        id={field.key}
        getAriaLabel={() => field.label}
        min={Number(field.floor)}
        max={Number(field.ceiling)}
        step={Number(field.step)}
        value={value}
        onValueChange={(next) => onChange(typeof next === "number" ? next : Number(next[0] ?? value))}
        className="mt-1"
      />
      <div className="flex w-full justify-between text-[0.75rem] text-[color:var(--muted-foreground)] tabular-nums">
        <span>
          {field.floor} {field.unit}
        </span>
        <span>
          {field.ceiling} {field.unit}
        </span>
      </div>
    </Field>
  );
}

export function LimitsPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [values, setValues] = useState<Record<LimitKey, number> | null>(null);
  const [saved, setSaved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Your limits";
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
        setValues(toNumbers(body.limits, body.fields));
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
      const body = {
        u: params.get("u"),
        until: params.get("until"),
        sig: params.get("sig"),
        values: Object.fromEntries(state.fields.map((field) => [field.key, amountText(field, values[field.key])])),
      };
      const response = await fetch("/limits", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const answer = (await response.json()) as { limits?: PersonLimitsView; message?: string };
      if (!response.ok || !answer.limits) {
        setProblem(answer.message ?? "Those numbers could not be saved.");
        return;
      }
      setState({ kind: "ready", fields: state.fields, updatedAt: answer.limits.updated_at });
      setValues(toNumbers(answer.limits, state.fields));
      setSaved(true);
    } catch {
      setProblem("Bailey could not be reached, so nothing was saved.");
    } finally {
      setSaving(false);
    }
  }, [query, state, values]);

  const when = (() => {
    const until = Number(new URLSearchParams(query).get("until"));
    if (!Number.isFinite(until)) return null;
    return new Date(until * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  })();

  return (
    <div className="mx-auto w-full max-w-[720px] px-6 pb-14">
      <header className="pt-8">
        <span className="inline-flex items-center gap-2.5">
          <Mark />
          <span className="type-wordmark">Bailey</span>
        </span>
      </header>

      <main>
        <h1 className="type-title mt-16">Your limits</h1>
        <p className="type-lede">
          These are yours to set. Bailey checks them before every buy and every transfer, and anything above them is
          refused with the number it hit.
        </p>

        {state.kind === "ready" && saved ? (
          <Alert
            role="status"
            className="banner-in mt-8 border-[color:var(--border)] bg-[color:var(--card)] text-[0.9375rem] text-[color:var(--muted-foreground)]"
          >
            <span>
              <span className="checked text-[color:var(--foreground)]">Saved</span> — these are the numbers Bailey
              checks from now on.
            </span>
          </Alert>
        ) : null}

        {problem ? (
          <Alert variant="error" role="status" className="banner-in mt-8 text-[0.9375rem]">
            {problem}
          </Alert>
        ) : null}

        {state.kind === "closed" ? (
          <>
            <Alert variant="error" className="banner-in mt-8 text-[0.9375rem]">
              {state.reason}
            </Alert>
            <p className="type-lede">Nothing was changed. Ask Bailey to send the link again.</p>
          </>
        ) : null}

        {state.kind === "loading" ? (
          <p className="mt-14 text-[0.9375rem] text-[color:var(--muted-foreground)]">Reading your limits…</p>
        ) : null}

        {state.kind === "ready" && values ? (
          <form
            className="mt-11"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {(["buy_", "send_"] as const).map((prefix, index) => {
              const fields = state.fields.filter((field) => field.key.startsWith(prefix));
              if (fields.length === 0) return null;
              return (
                <section
                  key={prefix}
                  className={
                    index === 0
                      ? "border-t border-[color:var(--border)] pt-8"
                      : "mt-11 border-t border-[color:var(--border)] pt-8"
                  }
                >
                  <h2 className="type-section">{prefix === "buy_" ? "Buying stock" : "Moving money out"}</h2>
                  <div className="mt-1">
                    {fields.map((field) => (
                      <SliderField
                        key={field.key}
                        field={field}
                        value={values[field.key]}
                        onChange={(value) => {
                          setSaved(false);
                          setValues((current) => ({ ...(current ?? values), [field.key]: value }));
                        }}
                      />
                    ))}
                  </div>
                </section>
              );
            })}

            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Button type="submit" size="xl" loading={saving}>
                Save limits
              </Button>
              <span className="text-[0.875rem] text-[color:var(--muted-foreground)]">A change applies straight away.</span>
            </div>
          </form>
        ) : null}
      </main>

      <footer className="mt-11 flex flex-wrap justify-between gap-x-6 gap-y-2 border-t border-[color:var(--border)] pt-6 text-[0.8125rem] text-[color:var(--muted-foreground)]">
        <span>
          {state.kind === "ready" && state.updatedAt
            ? `Last saved ${new Date(state.updatedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`
            : "Not changed from the starting numbers"}
        </span>
        {when ? <span>This link works until {when}</span> : null}
      </footer>
    </div>
  );
}
