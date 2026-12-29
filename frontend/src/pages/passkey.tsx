import { startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { FlowButton, FlowButtons, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";

/**
 * Passkey setup on its own: the one page a person can be sent before any transfer
 * exists, so they enrol once and every later approval is a tap.
 *
 * It takes the same signed link an approval does, because the server signs who
 * the passkey belongs to and for how long the link is good.
 */
type Stage = "loading" | "closed" | "ready" | "working" | "done" | "later";

export function PasskeyPage() {
  const [stage, setStage] = useState<Stage>("ready");
  const [problem, setProblem] = useState<string | null>(null);
  const [alreadyEnrolled, setAlreadyEnrolled] = useState<number | null>(null);
  const query = window.location.search;

  useEffect(() => {
    document.title = "Create your passkey";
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
        const body = (await response.json()) as { enrolled?: boolean; enrolled_at?: number | null; message?: string };
        if (!live) return;
        if (!response.ok) {
          setProblem(body.message ?? "This link no longer opens.");
          setStage("closed");
          return;
        }
        if (body.enrolled) {
          setAlreadyEnrolled(body.enrolled_at ?? null);
          setStage("done");
          return;
        }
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
    const params = new URLSearchParams(query);
    const link = {
      u: params.get("u"),
      until: params.get("until"),
      sig: params.get("sig"),
      chain: params.get("chain"),
      asset: params.get("asset"),
      to: params.get("to"),
      amount: params.get("amount"),
    };
    try {
      const asked = await fetch("/approve/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "register", ...link }),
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
        body: JSON.stringify({ kind: "register", challenge_id: body.challengeId, response, ...link }),
      });
      const answer = (await verified.json()) as { enrolled?: boolean; message?: string };
      if (!verified.ok) {
        setProblem(answer.message ?? "The passkey could not be saved.");
        setStage("ready");
        return;
      }
      setStage("done");
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be set up.");
      setStage("ready");
    }
  }, [query]);

  const closeable = stage === "ready" || stage === "working";

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("later")}>
      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Ask your assistant for a fresh one."} /> : null}

      {stage === "ready" ? (
        <FlowCard
          title="Create your passkey"
          lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves every payment — no password needed."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <FlowButtons>
            <FlowButton onClick={() => void enroll()}>Create your passkey</FlowButton>
            <FlowButton variant="quiet" onClick={() => setStage("later")}>
              Maybe later
            </FlowButton>
          </FlowButtons>
          <p className="flow-foot">One time, on this device. It never leaves your device — only the fact that it exists.</p>
        </FlowCard>
      ) : null}

      {stage === "working" ? (
        <FlowCard title="Waiting for your passkey" lede="Confirm with your fingerprint, face or screen lock.">
          <FlowButtons>
            <FlowButton busy disabled>
              Setting up
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "done" ? (
        <FlowCard title="Passkey is ready" lede="Your fingerprint, Face ID or screen lock now approves your payments.">
          <FlowDone title={alreadyEnrolled ? "Passkey already set up" : "Passkey set up"}>
            {alreadyEnrolled
              ? `This device was set up on ${new Date(alreadyEnrolled).toLocaleDateString("en-GB", { dateStyle: "medium" })}. Nothing else to do.`
              : "Nothing else to do here. Your assistant can ask for an approval whenever it needs one."}
          </FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "later" ? (
        <FlowCard
          title="No passkey, no transfers"
          lede="Without one, nothing can move. You can set it up any time from a new link."
        >
          <FlowButtons>
            <FlowButton onClick={() => setStage("ready")}>Set one up now</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
