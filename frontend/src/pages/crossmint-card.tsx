import { useCallback, useEffect, useRef, useState } from "react";
import {
  CrossmintPaymentMethodManagement,
  CrossmintProvider,
  type CrossmintPaymentMethod,
  type CrossmintPaymentMethodManagementRef,
} from "@crossmint/client-sdk-react-ui";
import { FlowButton, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";

/**
 * The page a person opens to save a card in Crossmint's vault.
 *
 * The card is typed into Crossmint's own form and never reaches our server:
 * what comes back is a payment method id, which we file against the person so
 * their orders can be paid with the card they saved.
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

/**
 * Crossmint's own words when the client key is missing the payment-methods
 * scopes are a wall of auth detail; say what the operator has to change.
 */
const explain = (message: string): string => {
  if (/payment-methods\.create|required scopes/i.test(message)) {
    return "Crossmint's client API key is missing the payment-methods scopes. In the Crossmint console, edit the client key to add payment-methods.create, payment-methods.read and payment-methods.update (and add this site's origin), then reload this page.";
  }
  return message;
};

export function CrossmintCardPage() {
  const form = useRef<CrossmintPaymentMethodManagementRef>(null);
  const link = linkFromQuery();
  const query = new URLSearchParams({ u: link.u, until: link.until, sig: link.sig }).toString();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [session, setSession] = useState<{ clientKey: string; jwt: string } | null>(null);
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
        const body = (await response.json().catch(() => ({}))) as { client_key?: string; jwt?: string; message?: string };
        if (!live) return;
        if (!response.ok || !body.client_key || !body.jwt) {
          setProblem(body.message ?? "Card saving is not available right now.");
          setStage("closed");
          return;
        }
        setSession({ clientKey: body.client_key, jwt: body.jwt });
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
      setSaving(true);
      setProblem(null);
      try {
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
    [link.u, link.until, link.sig],
  );

  const submit = useCallback(async () => {
    setProblem(null);
    const result = await form.current?.submit();
    if (result?.status === "selected" || result?.status === "saved") {
      await store(result.paymentMethod);
      return;
    }
    if (result?.status === "invalid" || result?.status === "failed" || result?.status === "unavailable") {
      setProblem(explain(result.message));
    }
  }, [store]);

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
