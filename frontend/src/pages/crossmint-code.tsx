import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { FlowButton, FlowButtons, FlowCard, FlowDetail, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import {
  CrossmintProtectedInputHost,
  crossmintProtectedInputUrl,
  type CrossmintProtectedField,
} from "@/lib/crossmintProtectedInput";

/**
 * The page a person opens to enter the one-time code their bank sent for a
 * card payment that was already submitted.
 *
 * The code is typed into Crossmint's own protected field: the vault collects
 * the value and hands this page only a reference, which is posted back to
 * Bailey to answer the store's checkout. Bailey never sees the code.
 */
type Stage = "loading" | "closed" | "enter" | "sending" | "done";

interface CodeField {
  key: string;
  label?: string;
  required?: boolean;
  handling?: string;
  input?: { kind?: string; placeholder?: string; display?: string; autoComplete?: string; inputMode?: string };
  selection?: unknown;
}

interface RequestData {
  client_key: string;
  jwt: string;
  question?: string | null;
  fields?: CodeField[];
  protected_keys?: string[];
  known_answers?: Record<string, unknown>;
  expires_at?: string | null;
  state?: string;
  order?: {
    order_id?: string;
    merchant?: string;
    title?: string;
    quantity?: number;
    total?: { amount?: string; currency?: string };
  };
}

const linkFromQuery = () => {
  const params = new URLSearchParams(window.location.search);
  return {
    u: params.get("u")?.trim() ?? "",
    order: params.get("order")?.trim() ?? "",
    request: params.get("request")?.trim() ?? "",
    until: params.get("until")?.trim() ?? "",
    sig: params.get("sig")?.trim() ?? "",
  };
};

const price = (money?: { amount?: string; currency?: string }) => {
  if (!money || typeof money.amount !== "string" || typeof money.currency !== "string") return "";
  const value = Number(money.amount);
  if (!Number.isFinite(value)) return `${money.amount} ${money.currency}`;
  const symbol = money.currency === "USD" ? "$" : money.currency === "NGN" ? "₦" : "";
  const shown = `${symbol}${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return symbol === "" ? `${shown} ${money.currency}` : shown;
};

const isProtectedField = (field: CodeField, keys: Set<string>) => keys.has(field.key) || field.handling === "protected";

/** One protected field, hosted in the vault's own iframe and spoken to with a handshake that keeps retrying. */
function ProtectedField({
  clientKey,
  field,
  disabled,
  invalid,
  hosts,
}: {
  clientKey: string;
  field: CodeField;
  disabled: boolean;
  invalid: boolean;
  hosts: RefObject<Record<string, CrossmintProtectedInputHost | null>>;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const host = useRef<CrossmintProtectedInputHost | null>(null);
  const [height, setHeight] = useState(52);
  const url = useMemo(
    () => crossmintProtectedInputUrl({ clientKey, field: field as unknown as CrossmintProtectedField }),
    [clientKey, field],
  );

  useEffect(() => {
    const iframe = iframeRef.current;
    if (iframe === null) return;
    const instance = new CrossmintProtectedInputHost(iframe, {
      onHeight: (next) => setHeight(Math.max(44, Math.ceil(next))),
    });
    host.current = instance;
    hosts.current[field.key] = instance;
    return () => {
      instance.destroy();
      host.current = null;
      hosts.current[field.key] = null;
    };
  }, [url, field.key, hosts]);

  useEffect(() => {
    host.current?.setState({ disabled, invalid });
  }, [disabled, invalid]);

  return (
    <iframe
      ref={iframeRef}
      src={url}
      title={field.label ?? "Protected field"}
      style={{
        border: "none",
        width: "calc(100% + 8px)",
        margin: "-4px",
        overflow: "hidden",
        display: "block",
        height: `${height}px`,
        backgroundColor: "transparent",
      }}
    />
  );
}

export function CrossmintCodePage() {
  const link = linkFromQuery();
  const query = new URLSearchParams({ u: link.u, order: link.order, request: link.request, until: link.until, sig: link.sig }).toString();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [data, setData] = useState<RequestData | null>(null);
  const [standard, setStandard] = useState<Record<string, string>>({});
  const hosts = useRef<Record<string, CrossmintProtectedInputHost | null>>({});
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    document.title = "Enter the code your bank sent";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => {
      alive.current = false;
      robots.remove();
    };
  }, []);

  const load = useCallback(async () => {
    if (link.u === "" || link.order === "" || link.request === "" || link.until === "" || link.sig === "") {
      setProblem("This link is missing the payment it belongs to. Ask Bailey for a new one.");
      setStage("closed");
      return;
    }
    try {
      const response = await fetch(`/crossmint/code/request?${query}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.json().catch(() => ({}))) as RequestData & { message?: string };
      if (!alive.current) return;
      if (!response.ok || !body.client_key || !body.jwt) {
        setProblem(body.message ?? "This code request is not available right now. Go back to Bailey and read the order.");
        setStage("closed");
        return;
      }
      setData(body);
      if (body.state === "submitted") {
        setStage("done");
        return;
      }
      const known = body.known_answers ?? {};
      const initial: Record<string, string> = {};
      for (const field of body.fields ?? []) {
        const value = known[field.key];
        if (typeof value === "string") initial[field.key] = value;
      }
      setStandard(initial);
      setProblem(null);
      setStage("enter");
    } catch {
      if (alive.current) {
        setProblem("Bailey could not be reached. Try again in a moment.");
        setStage("closed");
      }
    }
  }, [link.u, link.order, link.request, link.until, link.sig, query]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = useCallback(async () => {
    if (data === null) return;
    setStage("sending");
    setProblem(null);
    try {
      const protectedKeys = new Set(data.protected_keys ?? []);
      const fields = data.fields ?? [];
      const answers: Record<string, unknown> = {};
      for (const field of fields) {
        if (!isProtectedField(field, protectedKeys)) continue;
        const host = hosts.current[field.key];
        if (!host) {
          setProblem("The secure code field has not loaded yet. Wait a moment and try again.");
          setStage("enter");
          return;
        }
        const result = await host.collect(data.jwt, data.client_key, data.expires_at ?? undefined);
        if (result.status !== "collected") {
          setProblem(result.message);
          setStage("enter");
          return;
        }
        answers[field.key] = result.input;
      }
      for (const field of fields) {
        if (isProtectedField(field, protectedKeys)) continue;
        const value = (standard[field.key] ?? "").trim();
        if (value !== "") answers[field.key] = value;
      }
      const response = await fetch(`/crossmint/code/submit?${query}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ request_id: link.request, answers }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      if (!alive.current) return;
      if (!response.ok) {
        setProblem(body.message ?? "The code could not be sent. Try again.");
        setStage(response.status === 409 || response.status === 410 ? "closed" : "enter");
        return;
      }
      setStage("done");
    } catch {
      if (alive.current) {
        setProblem("The code could not be sent. Try again.");
        setStage("enter");
      }
    }
  }, [data, link.request, query, standard]);

  const fields = data?.fields ?? [];
  const protectedKeys = new Set(data?.protected_keys ?? []);
  const order = data?.order;
  const protectedFields = fields.filter((field) => isProtectedField(field, protectedKeys));
  const standardFields = fields.filter((field) => !isProtectedField(field, protectedKeys));

  return (
    <FlowShell onDismiss={() => setStage("closed")}>
      {stage === "loading" ? (
        <FlowCard title="Enter the code your bank sent" lede="One moment — reading the payment this link belongs to." />
      ) : null}
      {stage === "closed" ? <FlowCard title="This link cannot be used" lede={problem ?? "Ask Bailey for a new link."} /> : null}
      {(stage === "enter" || stage === "sending") && data !== null ? (
        <FlowCard
          title="Enter the code your bank sent"
          lede={
            data.question ??
            "Your bank sent a one-time code for this payment. Enter it here — it goes straight to your card vault, never through Bailey, and the store finishes the payment after that."
          }
        >
          {order ? (
            <FlowDetail>
              <span className="flow-label">Shop</span>
              <span className="flow-value">{order.merchant ?? "Store"}</span>
              <span className="flow-label">Item</span>
              <span className="flow-value">
                {order.title ?? "Order"}
                {typeof order.quantity === "number" && order.quantity > 1 ? ` × ${order.quantity}` : ""}
              </span>
              <span className="flow-label">Total</span>
              <span className="flow-total">{price(order.total)}</span>
            </FlowDetail>
          ) : null}
          {problem !== null ? <FlowProblem>{problem}</FlowProblem> : null}
          <div className="flow-stack">
            {protectedFields.map((field) => (
              <div className="flow-field" key={field.key}>
                <span className="flow-label">{field.label ?? field.key}</span>
                <ProtectedField
                  clientKey={data.client_key}
                  field={field}
                  disabled={stage === "sending"}
                  invalid={problem !== null}
                  hosts={hosts}
                />
              </div>
            ))}
            {standardFields.map((field) => (
              <label className="flow-field" key={field.key}>
                <span className="flow-label">{field.label ?? field.key}</span>
                <span className="flow-input-shell">
                  <input
                    className="flow-input"
                    type={field.input?.display === "masked" ? "password" : "text"}
                    name={field.key}
                    placeholder={field.input?.placeholder}
                    autoComplete={field.input?.autoComplete}
                    value={standard[field.key] ?? ""}
                    onChange={(event) => setStandard((current) => ({ ...current, [field.key]: event.target.value }))}
                    disabled={stage === "sending"}
                    required={field.required !== false}
                  />
                </span>
              </label>
            ))}
          </div>
          <p className="flow-help">
            The code is typed into your card vault’s own field, so Bailey never sees it. Nothing is charged twice — the same payment finishes after the
            store checks the code.
          </p>
          <FlowButtons>
            <FlowButton busy={stage === "sending"} disabled={stage === "sending"} onClick={() => void submit()}>
              Continue
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
      {stage === "done" ? (
        <FlowCard title="Code sent">
          <FlowDone title="The payment is finishing">Go back to Bailey and say done — the store finishes the payment now.</FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
