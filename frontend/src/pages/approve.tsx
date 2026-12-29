import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import {
  FlowButton,
  FlowButtons,
  FlowCard,
  FlowDetail,
  FlowDone,
  FlowProblem,
} from "@/flow/parts";
import { InlineMark } from "@/flow/marks";
import { FlowShell } from "@/flow/shell";

/**
 * The card a person opens to approve one transfer with their own passkey.
 *
 * Two decisions live here, in the order they happen: set a passkey up (once per
 * person, once per device), then approve this exact set of terms. What the card
 * shows is what the signed link promised, so the API signs the same numbers.
 */
type Stage = "loading" | "closed" | "need-passkey" | "ready" | "working" | "approved" | "cancelled";

interface Terms {
  chain: "base" | "solana";
  asset: "usdc" | "native";
  to: string;
  amount: string;
}

interface GasView {
  sponsored: boolean;
  estimated: { amount: string; symbol: string } | null;
}

interface PageData {
  terms: Terms;
  terms_hash: string;
  enrolled: boolean;
  enrolled_at: number | null;
  passkeys?: Array<{ domain: string; current: boolean }>;
  window_minutes: number;
  gas?: GasView;
}

const symbolOf = (terms: Terms) => (terms.asset === "usdc" ? "USDC" : terms.chain === "base" ? "ETH" : "SOL");
const shortAddress = (address: string) => (address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-6)}` : address);
/** A stablecoin total reads as money; a native amount keeps its own unit. */
const money = (terms: Terms) => (terms.asset === "usdc" ? `$${Number(terms.amount).toFixed(2)}` : `${terms.amount} ${symbolOf(terms)}`);

const linkParams = (query: string) => {
  const params = new URLSearchParams(query);
  const terms = {
    u: params.get("u"),
    until: params.get("until"),
    sig: params.get("sig"),
    chain: params.get("chain"),
    asset: params.get("asset"),
    to: params.get("to"),
    amount: params.get("amount"),
  };
  return terms;
};

export function ApprovePage() {
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<PageData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [passkeyJustSet, setPasskeyJustSet] = useState(false);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Approve this transaction";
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
        const response = await fetch(`/approve/data${query}`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as PageData & { message?: string };
        if (!live) return;
        if (!response.ok) {
          setProblem(body.message ?? "This link no longer opens.");
          setStage("closed");
          return;
        }
        setData(body);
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

  const passkey = useCallback(
    async (kind: "register" | "approve") => {
      setStage("working");
      setProblem(null);
      try {
        const asked = await fetch("/approve/passkey/options", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind, ...linkParams(query) }),
        });
        const body = (await asked.json()) as { challengeId?: string; options?: never; message?: string };
        if (!asked.ok || !body.challengeId || !body.options) {
          setProblem(body.message ?? "The passkey request could not start.");
          setStage(kind === "register" ? "need-passkey" : "ready");
          return;
        }
        const response =
          kind === "register"
            ? await startRegistration({ optionsJSON: body.options })
            : await startAuthentication({ optionsJSON: body.options });
        const verified = await fetch("/approve/passkey/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind, challenge_id: body.challengeId, response, ...linkParams(query) }),
        });
        const answer = (await verified.json()) as { enrolled?: boolean; approved?: boolean; message?: string };
        if (!verified.ok) {
          setProblem(answer.message ?? "That did not go through.");
          setStage(kind === "register" ? "need-passkey" : "ready");
          return;
        }
        if (kind === "register") {
          setData((current) => (current ? { ...current, enrolled: true } : current));
          setPasskeyJustSet(true);
          setStage("ready");
          return;
        }
        setStage("approved");
      } catch (error) {
        const dismissed = error instanceof Error && error.name === "NotAllowedError";
        setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be used.");
        setStage(kind === "register" ? "need-passkey" : "ready");
      }
    },
    [query],
  );

  const terms = data?.terms ?? null;
  const gas = data?.gas ?? null;
  // Dragging the sheet away, tapping the scrim or pressing escape all mean the
  // same thing here: nothing is approved. An approval only happens on its button.
  const closeable = !["approved", "working", "loading", "closed", "cancelled"].includes(stage);

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("cancelled")}>
      {stage === "loading" ? <FlowCard title="Approve this transaction" lede="Reading the transfer…" /> : null}

      {stage === "closed" ? (
        <FlowCard title="This link is closed" lede={problem ?? "Open a fresh link from your assistant."} />
      ) : null}

      {stage === "need-passkey" && (!terms || !data?.enrolled) ? (
        passkeyJustSet ? (
          <FlowCard title="Passkey is ready" lede="Your fingerprint, Face ID or screen lock now approves transfers on this device.">
            <FlowButtons>
              <FlowButton onClick={() => void passkey("approve")}>Continue to approval</FlowButton>
              <FlowButton variant="quiet" onClick={() => setPasskeyJustSet(false)}>
                Review the details again
              </FlowButton>
            </FlowButtons>
          </FlowCard>
        ) : (
          <FlowCard
            title="Create your passkey"
            lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves this transfer — no password needed."
          >
            {problem ? <FlowProblem>{problem}</FlowProblem> : null}
            {(data?.passkeys ?? []).some((entry) => !entry.current) ? (
              <p className="flow-help">
                You have a passkey on {(data?.passkeys ?? []).filter((entry) => !entry.current).map((entry) => entry.domain).join(", ")}. A
                passkey only works on the address it was made on, so create one here to approve this transfer.
              </p>
            ) : null}
            {terms && data ? <TermsPanel terms={terms} windowMinutes={data.window_minutes} gas={gas} /> : null}
            <FlowButtons>
              <FlowButton onClick={() => void passkey("register")}>Create your passkey</FlowButton>
              <FlowButton variant="quiet" onClick={() => setStage("ready")}>
                Maybe later
              </FlowButton>
            </FlowButtons>
          </FlowCard>
        )
      ) : null}

      {stage === "ready" && terms && data ? (
        <FlowCard
          title="Approve this transaction"
          lede="Review the transaction details, then verify with your passkey."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          {passkeyJustSet ? <p className="flow-help">Passkey added — approve the transfer below.</p> : null}
          <TermsPanel terms={terms} windowMinutes={data.window_minutes} gas={gas} />
          <FlowButtons>
            {data.enrolled ? (
              <FlowButton onClick={() => void passkey("approve")}>Approve transaction</FlowButton>
            ) : (
              <FlowButton onClick={() => void passkey("register")}>Create your passkey</FlowButton>
            )}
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

      {stage === "approved" && terms && data ? (
        <FlowCard title="Transaction approved" lede="Nothing else to do here.">
          <FlowDone>
            <>
              The assistant can send{" "}
              <span className="flow-keep">
                {money(terms)}
                <InlineMark kind="asset" chain={terms.chain} asset={terms.asset} />
              </span>{" "}
              <span className="flow-keep">
                on
                <InlineMark kind="chain" chain={terms.chain} asset={terms.asset} />
              </span>{" "}
              now — once, within {data.window_minutes} minutes.
            </>
          </FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "cancelled" ? (
        <FlowCard title="Nothing was approved" lede="This transfer cannot go through unless you open the link again.">
          <FlowButtons>
            <FlowButton onClick={() => setStage("ready")}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}

/**
 * What is being sent, to whom, on which chain — and what the gas costs, in the
 * one shape that is true right now: sponsored, estimated, or paid from the wallet.
 */
function TermsPanel({
  terms,
  windowMinutes,
  gas,
}: {
  terms: Terms;
  windowMinutes: number;
  gas: GasView | null;
}) {
  const total = money(terms);
  return (
    <>
      <FlowDetail
        aside={
          <div className="flow-detail-row">
            <span>{gas?.sponsored ? "Gas" : "Gas fee"}</span>
            <span className="flow-detail-value" style={{ fontWeight: 500 }}>
              {gas?.sponsored
                ? "Sponsored — you pay none"
                : gas?.estimated
                  ? `≈ ${gas.estimated.amount} ${gas.estimated.symbol}`
                  : "Paid from your wallet"}
            </span>
          </div>
        }
      >
        <span className="flow-label">Sending</span>
        <span className="flow-value" style={{ fontFamily: "var(--font-mono)", fontSize: 13, lineHeight: "16px" }}>
          {shortAddress(terms.to)}
        </span>
        <span className="flow-label">Total</span>
        <span className="flow-total">{total}</span>
        <span className="flow-help">
          <span className="flow-keep">
            {terms.amount}
            <InlineMark kind="asset" chain={terms.chain} asset={terms.asset} />
          </span>{" "}
          <span className="flow-keep">
            on
            <InlineMark kind="chain" chain={terms.chain} asset={terms.asset} />
          </span>
        </span>
      </FlowDetail>
      <p className="flow-help">Approval is good for {windowMinutes} minutes, and for this transfer only.</p>
    </>
  );
}
