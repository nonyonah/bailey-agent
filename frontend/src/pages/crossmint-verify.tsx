import { useEffect, useState } from "react";
import {
  CrossmintProvider,
  OrderIntentVerification,
  type OrderIntentVerificationProps,
} from "@crossmint/client-sdk-react-ui";
import { FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import { explainCrossmint } from "@/lib/crossmint";

/**
 * The page a person opens to approve one card allowance with their passkey.
 *
 * Crossmint shows its own verification here — a passkey on the person's device,
 * or the bank's own step — over the exact amount and merchant Bailey asked for.
 * Nothing is charged on this page: approving the allowance lets the order be
 * paid, and the person tells Bailey when it is done.
 */
type Stage = "loading" | "closed" | "verify" | "done";

type OrderIntent = OrderIntentVerificationProps["orderIntent"];

export function CrossmintVerifyPage() {
  const params = new URLSearchParams(window.location.search);
  const intentId = params.get("intent")?.trim() ?? "";
  const u = params.get("u")?.trim() ?? "";
  const until = params.get("until")?.trim() ?? "";
  const sig = params.get("sig")?.trim() ?? "";
  const query = new URLSearchParams({ u, until, sig }).toString();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [session, setSession] = useState<{ clientKey: string; jwt: string; orderIntent: OrderIntent; jwksUrl?: string } | null>(null);

  useEffect(() => {
    document.title = "Approve a card payment with Bailey";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      if (intentId === "" || u === "" || until === "" || sig === "") {
        setProblem("This link is missing the payment it belongs to. Ask Bailey for a new one.");
        setStage("closed");
        return;
      }
      try {
        const response = await fetch(
          `/crossmint/order-intents/${encodeURIComponent(intentId)}?${query}`,
          { headers: { accept: "application/json" } },
        );
        const body = (await response.json().catch(() => ({}))) as {
          order_intent?: OrderIntent;
          client_key?: string;
          jwt?: string;
          jwks_url?: string;
          message?: string;
        };
        if (!live) return;
        if (!response.ok || !body.order_intent || !body.client_key || !body.jwt) {
          setProblem(body.message ?? "This payment approval is not available right now.");
          setStage("closed");
          return;
        }
        setSession({ clientKey: body.client_key, jwt: body.jwt, orderIntent: body.order_intent, ...(body.jwks_url ? { jwksUrl: body.jwks_url } : {}) });
        setStage("verify");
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
  }, [intentId, u, until, sig, query]);

  return (
    <FlowShell onDismiss={() => setStage("closed")}>
      {stage === "loading" ? (
        <FlowCard title="Approve this payment" lede="One moment — reading the allowance Bailey asked for." />
      ) : null}
      {stage === "closed" ? (
        <FlowCard title="This link cannot be used" lede={problem ?? "Ask Bailey for a new link."} />
      ) : null}
      {stage === "verify" && session !== null ? (
        <FlowCard
          title="Approve this payment"
          lede="Crossmint asks for your passkey over this exact amount and store. Nothing is charged until you approve."
        >
          <CrossmintProvider apiKey={session.clientKey}>
            <OrderIntentVerification
              orderIntent={session.orderIntent}
              displayName="Bailey"
              onVerificationComplete={() => {
                setProblem(null);
                setStage("done");
              }}
              onVerificationError={(error) => {
                setProblem(explainCrossmint(error instanceof Error ? error.message : "The approval did not go through. Try again.", session.jwksUrl));
              }}
            />
          </CrossmintProvider>
          {problem !== null ? <FlowProblem>{problem}</FlowProblem> : null}
        </FlowCard>
      ) : null}
      {stage === "done" ? (
        <FlowCard title="Approved">
          <FlowDone title="The allowance is approved">
            Go back to Bailey and say done — the order can be paid now.
          </FlowDone>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
