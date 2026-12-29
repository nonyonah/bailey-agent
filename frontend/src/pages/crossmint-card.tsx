import { startRegistration } from "@simplewebauthn/browser";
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
 * what comes back is a payment method id, which the server registers for Order
 * Intents as the card's owner and files against the person so their orders can
 * be paid with the card they saved. The passkey comes first: it is what approves
 * every charge, so the page creates it before a card is saved and a card without
 * one is never treated as ready to pay.
 */
type Stage = "loading" | "closed" | "passkey" | "form" | "done";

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
  const [enrolling, setEnrolling] = useState(false);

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
          enrolled?: boolean;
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
        setStage(body.enrolled === false ? "passkey" : "form");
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

  const createPasskey = useCallback(async () => {
    setEnrolling(true);
    setProblem(null);
    try {
      const asked = await fetch("/crossmint/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig }),
      });
      const body = (await asked.json().catch(() => ({}))) as {
        challengeId?: string;
        options?: never;
        enrolled?: boolean;
        message?: string;
      };
      if (!asked.ok) {
        setProblem(body.message ?? "The passkey setup could not start.");
        return;
      }
      if (body.enrolled === true) {
        setStage("form");
        return;
      }
      if (!body.challengeId || !body.options) {
        setProblem(body.message ?? "The passkey setup could not start.");
        return;
      }
      const response = await startRegistration({ optionsJSON: body.options });
      const verified = await fetch("/crossmint/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig, challenge_id: body.challengeId, response }),
      });
      const answer = (await verified.json().catch(() => ({}))) as { enrolled?: boolean; message?: string };
      if (!verified.ok || answer.enrolled !== true) {
        setProblem(answer.message ?? "The passkey could not be saved.");
        return;
      }
      setStage("form");
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be created.");
    } finally {
      setEnrolling(false);
    }
  }, [link.u, link.until, link.sig]);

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
        // Intents. The server registers it as the card's owner with the person's
        // own token — an id alone cannot attach somebody else's card — and files
        // it against the person once Crossmint accepts it.
        const response = await fetch("/crossmint/cards", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            u: link.u,
            until: link.until,
            sig: link.sig,
            payment_method_id: paymentMethod.paymentMethodId,
            email: buyerEmail,
            country_code: country,
            language_code: navigator.language || "en-US",
          }),
        });
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        if (!response.ok) {
          setProblem(body.message ?? "Crossmint could not register this card for payments. Check the email and country, then try again.");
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
      {stage === "passkey" ? (
        <FlowCard
          title="Create your passkey"
          lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves every payment with your card — no password needed, and it stays on this device."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <div className="flow-buttons">
            <FlowButton onClick={() => void createPasskey()} busy={enrolling}>
              Create your passkey
            </FlowButton>
          </div>
        </FlowCard>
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
            Your passkey is set up and the card is saved. Go back to Bailey and say done — your next order can be paid with this card.
          </FlowDone>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
