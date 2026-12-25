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
import { FlowShell } from "@/flow/shell";

/**
 * The card a person opens to approve one purchase with their own passkey.
 *
 * The link is signed over the order and its terms, so what the card shows is
 * what the API will approve. Nothing is paid here: the approval lets the
 * assistant finish the purchase at that exact total.
 */
type Stage = "loading" | "closed" | "need-passkey" | "ready" | "working" | "approved" | "cancelled";

interface Money {
  amount: string;
  currency: string;
}

interface PageData {
  order_id: string;
  title: string;
  merchant: string;
  total: Money;
  status: string;
  approved: boolean;
  enrolled: boolean;
}

const linkParams = (query: string) => {
  const params = new URLSearchParams(query);
  return {
    order: params.get("order"),
    terms: params.get("terms"),
    sig: params.get("sig"),
  };
};

const SHOP: Record<string, string> = {
  cinema: "Cinema",
  konga: "Konga",
  jumia: "Jumia",
  chowdeck: "Chowdeck",
  opencommerce: "OpenCommerce",
  supermart: "Supermart",
};

const shopName = (merchant: string) => SHOP[merchant] ?? merchant.charAt(0).toUpperCase() + merchant.slice(1);

const price = (money: Money) => {
  const symbol = money.currency === "NGN" ? "₦" : money.currency === "USD" ? "$" : "";
  const amount = Number(money.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${symbol}${amount}${money.currency === "USDC" ? " USDC" : ""}`;
};

export function OrderApprovePage() {
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<PageData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Approve this purchase";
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
        const response = await fetch(`/approve/order/data${query}`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as PageData & { message?: string };
        if (!live) return;
        if (!response.ok) {
          setProblem(body.message ?? "This link no longer opens.");
          setStage("closed");
          return;
        }
        setData(body);
        if (body.approved) {
          setStage("approved");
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

  const passkey = useCallback(
    async (kind: "register" | "approve") => {
      setStage("working");
      setProblem(null);
      try {
        const asked = await fetch("/approve/order/passkey/options", {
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
        const verified = await fetch("/approve/order/passkey/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind, challenge_id: body.challengeId, response, ...linkParams(query) }),
        });
        const answer = (await verified.json()) as { enrolled?: boolean; approved?: boolean; status?: string; message?: string };
        if (!verified.ok) {
          setProblem(answer.message ?? "That did not go through.");
          setStage(kind === "register" ? "need-passkey" : "ready");
          return;
        }
        if (kind === "register") {
          setData((current) => (current ? { ...current, enrolled: true } : current));
          setStage("ready");
          return;
        }
        setData((current) => (current ? { ...current, approved: true, status: answer.status ?? current.status } : current));
        setStage("approved");
      } catch (error) {
        const dismissed = error instanceof Error && error.name === "NotAllowedError";
        setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be used.");
        setStage(kind === "register" ? "need-passkey" : "ready");
      }
    },
    [query],
  );

  const closeable = !["approved", "working", "loading", "closed", "cancelled"].includes(stage);

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("cancelled")}>
      {stage === "loading" ? <FlowCard title="Approve this purchase" lede="Reading the order…" /> : null}

      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Open a fresh link from your assistant."} /> : null}

      {stage === "need-passkey" && data ? (
        <FlowCard title="Setup a passkey" lede="Set up a passkey with your fingerprint, Face ID or screen lock. No password needed.">
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <OrderPanel data={data} />
          <FlowButtons>
            <FlowButton onClick={() => void passkey("register")}>Continue</FlowButton>
            <FlowButton variant="quiet" onClick={() => setStage("ready")}>
              Maybe later
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "ready" && data ? (
        <FlowCard title="Approve this purchase" lede="Review the purchase, then verify with your passkey.">
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <OrderPanel data={data} />
          <FlowButtons>
            {data.enrolled ? (
              <FlowButton onClick={() => void passkey("approve")}>Approve purchase</FlowButton>
            ) : (
              <FlowButton onClick={() => void passkey("register")}>Set up a passkey</FlowButton>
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

      {stage === "approved" && data ? (
        <FlowCard title="Purchase approved" lede="Nothing else to do here.">
          <FlowDone>
            <>
              The assistant can finish this purchase at <span className="flow-keep">{price(data.total)}</span> at{" "}
              {shopName(data.merchant)} now.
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
        <FlowCard title="Nothing was approved" lede="This purchase cannot go through unless you open the link again.">
          <FlowButtons>
            <FlowButton onClick={() => setStage("ready")}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}

/** What is being bought, where, and for how much — the exact order the API will approve. */
function OrderPanel({ data }: { data: PageData }) {
  return (
    <>
      <FlowDetail>
        <span className="flow-label">Item</span>
        <span className="flow-value">{data.title}</span>
        <span className="flow-label">Shop</span>
        <span className="flow-value">{shopName(data.merchant)}</span>
        <span className="flow-label">Total</span>
        <span className="flow-total">{price(data.total)}</span>
      </FlowDetail>
      <p className="flow-help">Approval is for this purchase only.</p>
    </>
  );
}
