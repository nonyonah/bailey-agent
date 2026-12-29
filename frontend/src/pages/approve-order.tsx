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
 * The card a person opens to approve one order with their own passkey before
 * any card is charged for it.
 *
 * What the card shows is the order the signed link was minted for: the shop, the
 * item, the quantity and the total. The passkey over those exact terms is the
 * approval; nothing a model writes can stand in for it.
 */
type Stage = "loading" | "closed" | "need-passkey" | "ready" | "working" | "approved" | "cancelled";

interface OrderView {
  order_id: string;
  merchant: string;
  title: string;
  quantity: number;
  total: { amount: string; currency: string };
  max_spend: { amount: string; currency: string };
  status: string;
  approved: boolean;
}

interface PageData {
  order: OrderView;
  delivery?: string;
  terms_hash: string;
  enrolled: boolean;
  enrolled_at: number | null;
  passkeys?: Array<{ domain: string; current: boolean }>;
}

const linkParams = (query: string) => {
  const params = new URLSearchParams(query);
  return {
    order: params.get("order"),
    u: params.get("u"),
    until: params.get("until"),
    sig: params.get("sig"),
  };
};

const price = (money: { amount: string; currency: string }) =>
  `${money.currency === "USD" ? "$" : money.currency === "NGN" ? "₦" : ""}${Number(money.amount).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${money.currency === "USDC" ? "USDC" : ""}`.trim();

const shop = (merchant: string) => (merchant === "" ? merchant : merchant[0]!.toUpperCase() + merchant.slice(1));

export function ApproveOrderPage() {
  const query = window.location.search;
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<PageData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Approve this order";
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
        if (body.order.approved) {
          setStage("approved");
          return;
        }
        if (body.order.status !== "awaiting_user") {
          setProblem(
            body.order.status === "failed" || body.order.status === "cancelled"
              ? "This order was closed, so there is nothing to approve."
              : `This order is already ${body.order.status}; there is nothing to approve.`,
          );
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
        const answer = (await verified.json()) as { enrolled?: boolean; approved?: boolean; message?: string };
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
        setStage("approved");
      } catch (error) {
        const dismissed = error instanceof Error && error.name === "NotAllowedError";
        setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be used.");
        setStage(kind === "register" ? "need-passkey" : "ready");
      }
    },
    [query],
  );

  const order = data?.order ?? null;
  const otherDomains = (data?.passkeys ?? []).filter((entry) => !entry.current).map((entry) => entry.domain);
  const closeable = !["approved", "working", "loading", "closed", "cancelled"].includes(stage);

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("cancelled")}>
      {stage === "loading" ? <FlowCard title="Approve this order" lede="Reading what is being asked…" /> : null}

      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Open a fresh link from your assistant."} /> : null}

      {stage === "need-passkey" && order ? (
        <FlowCard
          title="Create your passkey"
          lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves this order — no password needed, and it stays on this device."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          {otherDomains.length > 0 ? (
            <p className="flow-help">
              You have a passkey on {otherDomains.join(", ")}. A passkey only works on the address it was made on, so create one here to
              approve this order.
            </p>
          ) : null}
          <OrderPanel order={order} delivery={data?.delivery} />
          <FlowButtons>
            <FlowButton onClick={() => void passkey("register")}>Create your passkey</FlowButton>
            <FlowButton variant="quiet" onClick={() => setStage("ready")}>
              Not now
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "ready" && order ? (
        <FlowCard title="Approve this order" lede="Your assistant pays this order with the card in your vault only after you approve it here.">
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <OrderPanel order={order} delivery={data?.delivery} />
          <FlowButtons>
            {data?.enrolled ? (
              <FlowButton onClick={() => void passkey("approve")}>Approve {price(order.total)}</FlowButton>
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

      {stage === "approved" && order ? (
        <FlowCard title="Order approved" lede="Nothing else to do here.">
          <FlowDone>{`${shop(order.merchant)} · ${price(order.total)}`}</FlowDone>
          <p className="flow-help">
            Your assistant can now pay this order with the card in your vault. Nothing is charged until the card pays; go back to
            your chat to follow it.
          </p>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "cancelled" ? (
        <FlowCard title="Nothing was approved" lede="Your assistant cannot pay this order with your card unless you open the link again.">
          <FlowButtons>
            <FlowButton onClick={() => setStage("ready")}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}

/** Exactly what the order is, in the words the API will charge. */
function OrderPanel({ order, delivery }: { order: OrderView; delivery?: string }) {
  return (
    <>
      <FlowDetail>
        <span className="flow-label">Shop</span>
        <span className="flow-value">{shop(order.merchant)}</span>
        <span className="flow-label">Item</span>
        <span className="flow-value">
          {order.title}
          {order.quantity > 1 ? ` × ${order.quantity}` : ""}
        </span>
        {delivery ? (
          <>
            <span className="flow-label">Delivery</span>
            <span className="flow-value">{delivery}</span>
          </>
        ) : null}
        <span className="flow-label">Total</span>
        <span className="flow-total">{price(order.total)}</span>
        {order.max_spend.amount !== order.total.amount || order.max_spend.currency !== order.total.currency ? (
          <>
            <span className="flow-label">Most you allowed</span>
            <span className="flow-value">{price(order.max_spend)}</span>
          </>
        ) : null}
      </FlowDetail>
      <p className="flow-help">This approves this one order only, for this shop and this total. Nothing is charged until your card pays.</p>
    </>
  );
}
