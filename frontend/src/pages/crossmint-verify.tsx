import { useCallback, useEffect, useRef, useState } from "react";
import {
  CrossmintProvider,
  OrderIntentVerification,
  type OrderIntentVerificationProps,
} from "@crossmint/client-sdk-react-ui";
import { FlowButton, FlowButtons, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import { explainVault } from "@/lib/crossmint";

/**
 * The page a person opens to approve one card allowance with their passkey.
 *
 * The vault shows its own verification here — a passkey on the person's device,
 * or the bank's own step — over the exact amount and merchant Bailey asked for.
 * Nothing is charged on this page: approving the allowance lets the order be
 * paid, and the person tells Bailey when it is done.
 *
 * The card network can take a few seconds to mark its rail active after its own
 * step finishes, so the page reads the allowance back and only says approved
 * once the rail really is active. An error after the step finished may still
 * mean the approval landed: the allowance is read again before it is reported.
 */
type Stage = "loading" | "closed" | "verify" | "confirming" | "unconfirmed" | "done";

type OrderIntent = OrderIntentVerificationProps["orderIntent"];
type Rail = { rail?: string; status?: string };

const railsOf = (intent: OrderIntent | null | undefined): Rail[] => {
  const rails = (intent as { rails?: unknown } | null | undefined)?.rails;
  return Array.isArray(rails) ? (rails as Rail[]) : [];
};

/** Whether the card network's own rail has become active. spt is the same rail under its other name. */
const networkApproved = (intent: OrderIntent | null | undefined): boolean =>
  railsOf(intent).some((rail) => (rail.rail === "agentic-token" || rail.rail === "spt") && rail.status === "active");

const CONFIRM_ATTEMPTS = 20;
const CONFIRM_DELAY_MS = 1_500;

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
  const alive = useRef(true);

  const linkOpen = until !== "" && Number.isFinite(Number(until)) && Number(until) * 1000 > Date.now();

  const readIntent = useCallback(async (): Promise<OrderIntent | null> => {
    try {
      const response = await fetch(
        `/crossmint/order-intents/${encodeURIComponent(intentId)}?${query}`,
        { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) },
      );
      const body = (await response.json().catch(() => ({}))) as { order_intent?: OrderIntent };
      return response.ok && body.order_intent ? body.order_intent : null;
    } catch {
      return null;
    }
  }, [intentId, query]);

  /** Wait for the card network's own record to show its rail active. */
  const confirm = useCallback(async () => {
    if (!linkOpen) {
      setProblem("This link has expired. Ask Bailey for a new one. Nothing has been charged.");
      setStage("closed");
      return;
    }
    setStage("confirming");
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      if (Number(until) * 1000 <= Date.now()) {
        setProblem("This link has expired. Ask Bailey for a new one. Nothing has been charged.");
        setStage("closed");
        return;
      }
      const intent = await readIntent();
      if (!alive.current) return;
      if (networkApproved(intent)) {
        setProblem(null);
        setStage("done");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY_MS));
      if (!alive.current) return;
    }
    setStage("unconfirmed");
  }, [readIntent, linkOpen, until]);

  useEffect(() => {
    alive.current = true;
    document.title = "Approve a card payment with Bailey";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => {
      alive.current = false;
      robots.remove();
    };
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      if (intentId === "" || u === "" || until === "" || sig === "") {
        setProblem("This link is missing the payment it belongs to. Ask Bailey for a new one.");
        setStage("closed");
        return;
      }
      if (!linkOpen) {
        setProblem("This link has expired. Ask Bailey for a new one. Nothing has been charged.");
        setStage("closed");
        return;
      }
      try {
        const response = await fetch(
          `/crossmint/order-intents/${encodeURIComponent(intentId)}?${query}`,
          { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) },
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
        // The allowance may already be approved (the person came back to the
        // same link): the rail is the authority, not the first answer.
        if (networkApproved(body.order_intent)) {
          setStage("done");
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
  }, [intentId, u, until, sig, query, linkOpen]);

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
          lede="Your card vault asks for your passkey over this exact amount and store. Nothing is charged until you approve."
        >
          <CrossmintProvider apiKey={session.clientKey}>
            <OrderIntentVerification
              orderIntent={session.orderIntent}
              displayName="Bailey"
              onVerificationComplete={() => {
                void confirm();
              }}
              onVerificationError={(error) => {
                void (async () => {
                  // The card network's step can finish and still report an
                  // error here: read the allowance before saying it failed.
                  const intent = await readIntent();
                  if (!alive.current) return;
                  if (networkApproved(intent)) {
                    setProblem(null);
                    setStage("done");
                    return;
                  }
                  setProblem(explainVault(error instanceof Error ? error.message : "The approval did not go through. Try again.", session.jwksUrl));
                })();
              }}
            />
          </CrossmintProvider>
          {problem !== null ? <FlowProblem>{problem}</FlowProblem> : null}
        </FlowCard>
      ) : null}
      {stage === "confirming" ? (
        <FlowCard
          title="Confirming with your card network"
          lede="One moment — checking that the allowance is active before anything is paid."
        />
      ) : null}
      {stage === "unconfirmed" ? (
        <FlowCard
          title="Not confirmed yet"
          lede="Your card network has not marked the allowance active yet. Wait a few seconds and check again; if it still is not approved, go back to Bailey and say so — nothing has been charged."
        >
          <FlowButtons>
            <FlowButton onClick={() => void confirm()}>Check again</FlowButton>
          </FlowButtons>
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
