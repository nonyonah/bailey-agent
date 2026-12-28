import { useCallback, useEffect, useRef, useState } from "react";
import {
  CrossmintPaymentMethodManagement,
  CrossmintProvider,
  type CrossmintPaymentMethod,
  type CrossmintPaymentMethodManagementRef,
} from "@crossmint/client-sdk-react-ui";
import { FlowButton, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import { explainCrossmint } from "@/lib/crossmint";

/**
 * The page a person opens to save a card in Crossmint's vault.
 *
 * The card is typed into Crossmint's own form and never reaches our server:
 * what comes back is a payment method id, which we file against the person so
 * their orders can be paid with the card they saved. Before it is filed, the
 * card is registered for Order Intents with Crossmint from the browser — an
 * order intent cannot be minted for a card that was never registered.
 */
type Stage = "loading" | "closed" | "form" | "done";

const linkFromQuery = () => {
  const params = new URLSearchParams(window.location.search);
  return {
    u: params.get("u")?.trim() ?? "",
    until: params.get("until")?.trim() ?? "",
    sig: params.get("sig")?.trim() ?? "",
  };
};

/** The country Crossmint should register the card under, before the person changes it. */
const initialCountry = (saved?: string) => {
  if (saved !== undefined && /^[A-Za-z]{2}$/.test(saved)) return saved.toUpperCase();
  const region = (navigator.language.split("-")[1] ?? "").toUpperCase();
  return /^[A-Z]{2}$/.test(region) ? region : "NG";
};

export function CrossmintCardPage() {
  const form = useRef<CrossmintPaymentMethodManagementRef>(null);
  const link = linkFromQuery();
  const query = new URLSearchParams({ u: link.u, until: link.until, sig: link.sig }).toString();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [session, setSession] = useState<{ clientKey: string; jwt: string; jwksUrl?: string } | null>(null);
  const [email, setEmail] = useState("");
  const [countryCode, setCountryCode] = useState("NG");
  const [ready, setReady] = useState(false);
  const [complete, setComplete] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    document.title = "Save a card with Bailey";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      if (link.u === "" || link.until === "" || link.sig === "") {
        setProblem("This link is missing the person it belongs to. Ask Bailey for a new one.");
        setStage("closed");
        return;
      }
      try {
        const response = await fetch(`/crossmint/session?${query}`, {
          headers: { accept: "application/json" },
        });
        const body = (await response.json().catch(() => ({}))) as {
          client_key?: string;
          jwt?: string;
          jwks_url?: string;
          email?: string;
          country_code?: string;
          message?: string;
        };
        if (!live) return;
        if (!response.ok || !body.client_key || !body.jwt) {
          setProblem(body.message ?? "Card saving is not available right now.");
          setStage("closed");
          return;
        }
        setSession({ clientKey: body.client_key, jwt: body.jwt, ...(body.jwks_url ? { jwksUrl: body.jwks_url } : {}) });
        if (typeof body.email === "string" && body.email !== "") setEmail(body.email);
        setCountryCode(initialCountry(body.country_code));
        setStage("form");
      } catch {
        if (live) {
          setProblem("Bailey could not be reached. Try again in a moment.");
          setStage("closed");
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [link.u, link.until, link.sig, query]);

  const store = useCallback(
    async (paymentMethod: CrossmintPaymentMethod) => {
      if (session === null) return;
      const buyerEmail = email.trim();
      const country = countryCode.trim().toUpperCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail)) {
        setProblem("Enter the email Crossmint should register this card under, then press Use this card.");
        return;
      }
      if (!/^[A-Z]{2}$/.test(country)) {
        setProblem("Enter a two-letter country code, such as NG or US.");
        return;
      }
      setSaving(true);
      setProblem(null);
      try {
        // Crossmint only mints an order intent for a card registered for Order
        // Intents. The PUT is idempotent, so picking an existing card registers
        // it too, without re-typing the number.
        const apiBase = session.clientKey.startsWith("ck_staging_") ? "https://staging.crossmint.com" : "https://www.crossmint.com";
        const registration = await fetch(
          `${apiBase}/api/2026-09-16/payment-methods/${encodeURIComponent(paymentMethod.paymentMethodId)}/order-intent-registration`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "X-API-KEY": session.clientKey,
              Authorization: `Bearer ${session.jwt}`,
            },
            body: JSON.stringify({
              email: buyerEmail,
              countryCode: country,
              languageCode: navigator.language || "en-US",
            }),
          },
        );
        if (!registration.ok) {
          const detail = (await registration.json().catch(() => ({}))) as { message?: string };
          setProblem(detail.message ?? "Crossmint could not register this card for payments. Check the email and country, then try again.");
          return;
        }
        const response = await fetch("/crossmint/cards", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig, payment_method_id: paymentMethod.paymentMethodId }),
        });
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        if (!response.ok) {
          setProblem(body.message ?? "Your card was saved, but Bailey could not keep it. Try again.");
          return;
        }
        setStage("done");
      } catch {
        setProblem("Your card was saved, but Bailey could not be reached. Try again in a moment.");
      } finally {
        setSaving(false);
      }
    },
    [link.u, link.until, link.sig, session, email, countryCode],
  );

  const submit = useCallback(async () => {
    setProblem(null);
    const result = await form.current?.submit();
    if (result?.status === "selected" || result?.status === "saved") {
      await store(result.paymentMethod);
      return;
    }
    if (result?.status === "invalid" || result?.status === "failed" || result?.status === "unavailable") {
      setProblem(explainCrossmint(result.message, session?.jwksUrl));
    }
  }, [store, session?.jwksUrl]);

  return (
    <FlowShell onDismiss={() => setStage("closed")}>
      {stage === "loading" ? (
        <FlowCard title="Your cards" lede="One moment — opening Crossmint's secure card form." />
      ) : null}
      {stage === "closed" ? (
        <FlowCard title="This link cannot be used" lede={problem ?? "Ask Bailey for a new link."} />
      ) : null}
      {stage === "form" && session !== null ? (
        <FlowCard
          title="Your cards"
          lede="Add a card or pick one to use for your next order. Cards go straight to Crossmint's vault — Bailey never sees the number. You approve every payment with your passkey."
        >
          <div className="flow-stack">
            <label className="flow-field">
              <span className="flow-label">Email for the card</span>
              <span className="flow-input-shell">
                <input
                  className="flow-input"
                  type="email"
                  name="email"
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </span>
            </label>
            <label className="flow-field">
              <span className="flow-label">Country</span>
              <span className="flow-input-shell">
                <input
                  className="flow-input"
                  type="text"
                  name="country"
                  autoComplete="country"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="NG"
                  maxLength={2}
                  value={countryCode}
                  onChange={(event) => setCountryCode(event.target.value.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 2))}
                  required
                />
              </span>
            </label>
          </div>
          <CrossmintProvider apiKey={session.clientKey}>
            <CrossmintPaymentMethodManagement
              ref={form}
              jwt={session.jwt}
              allowedModes={["new", "existing"]}
              onReady={() => setReady(true)}
              onChange={(event) => {
                setComplete(event.complete);
                setProblem(null);
              }}
              onPaymentMethodSelected={store}
            />
          </CrossmintProvider>
          {problem !== null ? <FlowProblem>{problem}</FlowProblem> : null}
          <div className="flow-buttons">
            <FlowButton onClick={() => void submit()} disabled={!ready || !complete} busy={saving}>
              Use this card
            </FlowButton>
          </div>
        </FlowCard>
      ) : null}
      {stage === "done" ? (
        <FlowCard title="Card saved">
          <FlowDone title="This card is ready">
            Go back to Bailey and say done — your next order can be paid with this card.
          </FlowDone>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
