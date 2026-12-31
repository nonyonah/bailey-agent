import { startAuthentication } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import {
  FlowButton,
  FlowButtons,
  FlowCard,
  FlowDetail,
  FlowDone,
  FlowProblem,
} from "@/flow/parts";
import { FlowShell } from "@/flow/shell";

/**
 * The card a person opens to grant their agent permission to repeat a purchase.
 *
 * Only the person can give this: the agent asks, the page shows the exact terms,
 * and the passkey over them is the grant. No API key and no model can approve it.
 */
type Stage = "loading" | "closed" | "need-passkey" | "ready" | "working" | "approved" | "cancelled";

interface GrantView {
  grant_id: string;
  status: "pending_approval" | "active" | "ended" | "revoked";
  merchant: string;
  title: string;
  quantity: number;
  max_per_order: { amount: string; currency: string };
  max_runs: number;
  runs_used: number;
  runs_left: number;
  expires_at: string;
  summary: string;
}

interface PageData {
  grant: GrantView;
  enrolled: boolean;
  passkeys?: Array<{ domain: string; current: boolean }>;
}

const linkParams = (query: string) => {
  const params = new URLSearchParams(query);
  return {
    grant: params.get("grant"),
    u: params.get("u"),
    until: params.get("until"),
    sig: params.get("sig"),
  };
};

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

const price = (money: { amount: string; currency: string }) =>
  `${money.currency === "USD" ? "$" : money.currency === "NGN" ? "₦" : ""}${Number(money.amount).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${money.currency === "USDC" ? "USDC" : ""}`.trim();

export function GrantApprovePage() {
  const query = window.location.search;
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<PageData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Allow repeat buys";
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
        const response = await fetch(`/approve/grant/data${query}`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as PageData & { message?: string };
        if (!live) return;
        if (!response.ok) {
          setProblem(body.message ?? "This link no longer opens.");
          setStage("closed");
          return;
        }
        setData(body);
        if (body.grant.status === "active") {
          setStage("approved");
          return;
        }
        if (body.grant.status !== "pending_approval") {
          setProblem(body.grant.summary);
          setStage("closed");
          return;
        }
        setStage(body.enrolled ? "ready" : "need-passkey");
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
  }, [query]);

  const passkey = useCallback(async () => {
    setStage("working");
    setProblem(null);
    try {
      const asked = await fetch("/approve/grant/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "approve", ...linkParams(query) }),
      });
      const body = (await asked.json()) as { challengeId?: string; options?: never; message?: string };
      if (!asked.ok || !body.challengeId || !body.options) {
        setProblem(body.message ?? "The passkey request could not start.");
        setStage("ready");
        return;
      }
      const response = await startAuthentication({ optionsJSON: body.options });
      const verified = await fetch("/approve/grant/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "approve", challenge_id: body.challengeId, response, ...linkParams(query) }),
      });
      const answer = (await verified.json()) as { enrolled?: boolean; approved?: boolean; grant?: GrantView; message?: string };
      if (!verified.ok) {
        setProblem(answer.message ?? "That did not go through.");
        setStage("ready");
        return;
      }
      if (answer.grant) setData((current) => (current ? { ...current, grant: answer.grant as GrantView } : current));
      setStage("approved");
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be used.");
      setStage("ready");
    }
  }, [query]);

  const grant = data?.grant ?? null;
  const closeable = !["approved", "working", "loading", "closed", "cancelled"].includes(stage);

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("cancelled")}>
      {stage === "loading" ? <FlowCard title="Allow repeat buys" lede="Reading what is being asked…" /> : null}

      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Open a fresh link from your assistant."} /> : null}

      {stage === "need-passkey" && grant ? (
        <FlowCard
          title="Create your passkey first"
          lede="A passkey with your fingerprint, Face ID or screen lock is what approves this — no password needed. It is created from the passkey link Bailey sent you in chat."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          {(data?.passkeys ?? []).some((entry) => !entry.current) ? (
            <p className="flow-help">
              You have a passkey on {(data?.passkeys ?? []).filter((entry) => !entry.current).map((entry) => entry.domain).join(", ")}. A
              passkey only works on the address it was made on: open your passkey link on this address to create one here, then open this
              link again.
            </p>
          ) : null}
          <GrantPanel grant={grant} />
          <p className="flow-help">
            Open the passkey link from your chat with Bailey, create your passkey on this address, then come back to this link to allow
            repeat buys. Ask Bailey for a fresh passkey link if you no longer have one.
          </p>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "ready" && grant ? (
        <FlowCard
          title="Allow repeat buys"
          lede="Your assistant can buy this again without asking each time, within exactly these terms."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <GrantPanel grant={grant} />
          {data?.enrolled ? null : (
            <p className="flow-help">
              This address has no passkey yet. Open your passkey link from Bailey on this address to create one, then open this link again
              to allow repeat buys.
            </p>
          )}
          <FlowButtons>
            {data?.enrolled ? <FlowButton onClick={() => void passkey()}>Allow repeat buys</FlowButton> : null}
            <FlowButton variant="danger" onClick={() => setStage("cancelled")}>
              Cancel
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "working" ? (
        <FlowCard title="Waiting for your passkey" lede="Confirm with your fingerprint, face or screen lock.">
          <FlowButtons>
            <FlowButton busy disabled>
              Verifying
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "approved" && grant ? (
        <FlowCard title="Repeat buys allowed" lede="Nothing else to do here.">
          <FlowDone>{grant.summary}</FlowDone>
          <p className="flow-help">
            Only your assistant can use this permission, only for this item, and only within these terms. You can revoke it at any
            time.
          </p>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "cancelled" ? (
        <FlowCard title="Nothing was allowed" lede="Your assistant cannot repeat this purchase unless you open the link again.">
          <FlowButtons>
            <FlowButton onClick={() => setStage("ready")}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}

/** Exactly what the grant covers, in the words the API will enforce. */
function GrantPanel({ grant }: { grant: GrantView }) {
  return (
    <>
      <FlowDetail>
        <span className="flow-label">Item</span>
        <span className="flow-value">{grant.title}</span>
        <span className="flow-label">Shop</span>
        <span className="flow-value">{grant.merchant}</span>
        <span className="flow-label">Up to, per order</span>
        <span className="flow-total">{price(grant.max_per_order)}</span>
        <span className="flow-label">Orders</span>
        <span className="flow-value">
          {grant.runs_left} of {grant.max_runs} left
        </span>
        <span className="flow-label">Good until</span>
        <span className="flow-value">{day(grant.expires_at)}</span>
      </FlowDetail>
      <p className="flow-help">This lets your assistant repeat this purchase without asking each time, within these terms only.</p>
    </>
  );
}
