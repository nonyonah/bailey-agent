import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { ChainMark } from "@/components/chain-mark";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * The page a person opens to approve one transfer with their own passkey.
 *
 * The terms come from a link signed over exactly them, so what this page shows
 * is what the API will sign. Enrolling happens once; approving is a single
 * assertion, good for the next few minutes and for nothing else.
 */
type Stage = "loading" | "closed" | "ready" | "working" | "approved";

interface Terms {
  chain: "base" | "solana";
  asset: "usdc" | "native";
  to: string;
  amount: string;
}

interface PageData {
  terms: Terms;
  terms_hash: string;
  enrolled: boolean;
  enrolled_at: number | null;
  window_minutes: number;
}

const symbolOf = (terms: Terms) => (terms.asset === "usdc" ? "USDC" : terms.chain === "base" ? "ETH" : "SOL");
const chainOf = (terms: Terms) => (terms.chain === "base" ? "Base" : "Solana");

export function ApprovePage() {
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<PageData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Approve a transfer";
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
        setStage("ready");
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

  const enroll = useCallback(async () => {
    setStage("working");
    setProblem(null);
    try {
      const params = new URLSearchParams(query);
      const asked = await fetch("/approve/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "register",
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          chain: params.get("chain"),
          asset: params.get("asset"),
          to: params.get("to"),
          amount: params.get("amount"),
        }),
      });
      const body = (await asked.json()) as { challengeId?: string; options?: never; message?: string };
      if (!asked.ok || !body.challengeId || !body.options) {
        setProblem(body.message ?? "The passkey setup could not start.");
        setStage("ready");
        return;
      }
      const response = await startRegistration({ optionsJSON: body.options });
      const verified = await fetch("/approve/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "register",
          challenge_id: body.challengeId,
          response,
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          chain: params.get("chain"),
          asset: params.get("asset"),
          to: params.get("to"),
          amount: params.get("amount"),
        }),
      });
      const answer = (await verified.json()) as { enrolled?: boolean; message?: string };
      if (!verified.ok) {
        setProblem(answer.message ?? "The passkey could not be saved.");
        setStage("ready");
        return;
      }
      setData((current) => (current ? { ...current, enrolled: true } : current));
      setStage("ready");
    } catch (error) {
      setProblem(error instanceof Error && error.name === "NotAllowedError" ? "The passkey prompt was dismissed." : "The passkey could not be set up.");
      setStage("ready");
    }
  }, [query]);

  const approve = useCallback(async () => {
    setStage("working");
    setProblem(null);
    try {
      const params = new URLSearchParams(query);
      const asked = await fetch("/approve/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "approve",
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          chain: params.get("chain"),
          asset: params.get("asset"),
          to: params.get("to"),
          amount: params.get("amount"),
        }),
      });
      const body = (await asked.json()) as { challengeId?: string; options?: never; message?: string };
      if (!asked.ok || !body.challengeId || !body.options) {
        setProblem(body.message ?? "The approval could not start.");
        setStage("ready");
        return;
      }
      const response = await startAuthentication({ optionsJSON: body.options });
      const verified = await fetch("/approve/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "approve",
          challenge_id: body.challengeId,
          response,
          u: params.get("u"),
          until: params.get("until"),
          sig: params.get("sig"),
          chain: params.get("chain"),
          asset: params.get("asset"),
          to: params.get("to"),
          amount: params.get("amount"),
        }),
      });
      const answer = (await verified.json()) as { approved?: boolean; message?: string };
      if (!verified.ok || !answer.approved) {
        setProblem(answer.message ?? "The approval did not verify, so nothing was approved.");
        setStage("ready");
        return;
      }
      setStage("approved");
    } catch (error) {
      setProblem(error instanceof Error && error.name === "NotAllowedError" ? "The passkey prompt was dismissed." : "The approval could not be completed.");
      setStage("ready");
    }
  }, [query]);

  const terms = data?.terms;

  return (
    <div className="mx-auto w-full max-w-[620px] px-6 pb-14">
      <header className="pt-8">
        <span className="inline-flex items-center gap-2.5">
          <span className="relative size-[22px] overflow-hidden rounded-[6px] bg-[color:var(--ring)]" aria-hidden="true">
            <span className="absolute inset-[5px] rotate-[-45deg] rounded-[2px] border-[1.5px] border-[color:var(--background)] border-r-transparent border-b-transparent" />
          </span>
          <span className="type-wordmark">Bailey</span>
        </span>
      </header>

      <main>
        <h1 className="type-title mt-16">Approve a transfer</h1>
        <p className="type-lede">
          {stage === "approved"
            ? "Approved. The assistant can send it now, once, within the next few minutes."
            : "Your passkey is what moves this, not a message in a chat. Check the details below, then approve them."}
        </p>

        {problem ? (
          <Alert variant="error" role="status" className="banner-in mt-8 text-[0.9375rem]">
            {problem}
          </Alert>
        ) : null}

        {stage === "loading" ? (
          <p className="mt-14 text-[0.9375rem] text-[color:var(--muted-foreground)]">Reading the transfer…</p>
        ) : null}

        {terms ? (
          <dl className="mt-11 grid gap-y-4 border-t border-[color:var(--border)] pt-8 text-[0.9375rem]">
            <Row name="Amount">{`${terms.amount} ${symbolOf(terms)}`}</Row>
            <Row name="Chain">
              <ChainMark chain={terms.chain} className="mr-2 -mt-px inline-block size-[1.05em] align-[-0.16em]" />
              {chainOf(terms)}
            </Row>
            <Row name="To">
              <span className="break-all font-mono text-[0.8125rem]">{terms.to}</span>
            </Row>
            {data ? <Row name="Good for">{`${data.window_minutes} minutes after you approve`}</Row> : null}
          </dl>
        ) : null}

        {stage === "ready" && terms ? (
          <div className="mt-8 flex flex-wrap items-center gap-4">
            {data?.enrolled ? (
              <Button size="xl" onClick={() => void approve()}>
                Approve with my passkey
              </Button>
            ) : (
              <Button size="xl" onClick={() => void enroll()}>
                Set up a passkey
              </Button>
            )}
            <span className="text-[0.875rem] text-[color:var(--muted-foreground)]">
              {data?.enrolled ? "Face ID, Touch ID, Windows Hello or a security key." : "One time, on this device."}
            </span>
          </div>
        ) : null}

        {stage === "working" ? (
          <p className="mt-8 text-[0.9375rem] text-[color:var(--muted-foreground)]">Waiting for your passkey…</p>
        ) : null}

        {stage === "approved" ? (
          <Alert role="status" className="banner-in mt-8 border-[color:var(--border)] bg-[color:var(--card)] text-[0.9375rem] text-[color:var(--muted-foreground)]">
            <span>
              <span className="checked text-[color:var(--foreground)]">Approved</span> — go back to the chat and ask it to
              send the same transfer.
            </span>
          </Alert>
        ) : null}
      </main>

      <footer className="mt-11 flex flex-wrap justify-between gap-x-6 gap-y-2 border-t border-[color:var(--border)] pt-6 text-[0.8125rem] text-[color:var(--muted-foreground)]">
        <span>Nothing is signed until you approve.</span>
        {data?.enrolled_at ? <span>Passkey added {new Date(data.enrolled_at).toLocaleDateString("en-GB", { dateStyle: "medium" })}</span> : null}
      </footer>
    </div>
  );
}

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[92px_1fr] items-baseline gap-4">
      <dt className="text-[color:var(--muted-foreground)]">{name}</dt>
      <dd className="m-0 tabular-nums">{children}</dd>
    </div>
  );
}
