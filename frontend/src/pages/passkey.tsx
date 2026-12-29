import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { FlowButton, FlowButtons, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";

/**
 * Passkey setup and management: the one page a person is sent to create their
 * passkey, and to see and remove the passkeys they already have.
 *
 * A passkey is made for one site (its domain): one made on one address works
 * there and nowhere else. So this page creates a passkey for the address it is
 * opened on, lists the passkeys saved on other addresses beside it, and removes
 * one only after the person confirms with a passkey on this address.
 */
type Stage = "loading" | "closed" | "ready" | "working" | "done" | "later";

interface PasskeyEntry {
  domain: string;
  created_at: number;
  current: boolean;
}

const day = (stamp: number) =>
  new Date(stamp).toLocaleDateString("en-GB", { dateStyle: "medium" });

export function PasskeyPage() {
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [enrolledAt, setEnrolledAt] = useState<number | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyEntry[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const query = window.location.search;
  const here = window.location.hostname.toLowerCase();

  useEffect(() => {
    document.title = "Create your passkey";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, []);

  const load = useCallback(async (live: () => boolean) => {
    try {
      const response = await fetch(`/approve/data${query}`, { headers: { accept: "application/json" } });
      const body = (await response.json()) as {
        enrolled?: boolean;
        enrolled_at?: number | null;
        passkeys?: PasskeyEntry[];
        message?: string;
      };
      if (!live()) return;
      if (!response.ok) {
        setProblem(body.message ?? "This link no longer opens.");
        setStage("closed");
        return;
      }
      setPasskeys(body.passkeys ?? []);
      setEnrolledAt(body.enrolled_at ?? null);
      setStage(body.enrolled ? "done" : "ready");
    } catch {
      if (live()) {
        setProblem("Bailey could not be reached. Try again in a moment.");
        setStage("closed");
      }
    }
  }, [query]);

  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => {
      live = false;
    };
  }, [load]);

  const link = useCallback(() => {
    const params = new URLSearchParams(query);
    return {
      u: params.get("u"),
      until: params.get("until"),
      sig: params.get("sig"),
      chain: params.get("chain"),
      asset: params.get("asset"),
      to: params.get("to"),
      amount: params.get("amount"),
    };
  }, [query]);

  const enroll = useCallback(async () => {
    setStage("working");
    setProblem(null);
    try {
      const asked = await fetch("/approve/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "register", ...link() }),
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
        body: JSON.stringify({ kind: "register", challenge_id: body.challengeId, response, ...link() }),
      });
      const answer = (await verified.json()) as { enrolled?: boolean; message?: string };
      if (!verified.ok) {
        setProblem(answer.message ?? "The passkey could not be saved.");
        setStage("ready");
        return;
      }
      setStage("done");
      await load(() => true);
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be set up.");
      setStage("ready");
    }
  }, [link, load]);

  const remove = useCallback(async (domain: string) => {
    setRemoving(domain);
    setProblem(null);
    try {
      const asked = await fetch("/approve/passkey/remove/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, ...link() }),
      });
      const body = (await asked.json()) as { challengeId?: string; options?: never; message?: string };
      if (!asked.ok || !body.challengeId || !body.options) {
        setProblem(body.message ?? "Removing that passkey could not start.");
        setRemoving(null);
        return;
      }
      const response = await startAuthentication({ optionsJSON: body.options });
      const verified = await fetch("/approve/passkey/remove/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, challenge_id: body.challengeId, response, ...link() }),
      });
      const answer = (await verified.json()) as { removed?: boolean; passkeys?: PasskeyEntry[]; message?: string };
      if (!verified.ok) {
        setProblem(answer.message ?? "That passkey could not be removed.");
        setRemoving(null);
        return;
      }
      setPasskeys(answer.passkeys ?? []);
      setConfirming(null);
      setRemoving(null);
      if (domain === here) {
        setEnrolledAt(null);
        setStage("ready");
      }
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "That passkey could not be removed.");
      setRemoving(null);
    }
  }, [here, link]);

  const replace = useCallback(async () => {
    setReplacing(true);
    setProblem(null);
    try {
      const asked = await fetch("/approve/passkey/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(link()),
      });
      const body = (await asked.json()) as { reset?: boolean; message?: string };
      if (!asked.ok) {
        setProblem(body.message ?? "That passkey could not be replaced.");
        setReplacing(false);
        return;
      }
      setEnrolledAt(null);
      setReplacing(false);
      await enroll();
    } catch {
      setProblem("Bailey could not be reached. Try again in a moment.");
      setReplacing(false);
    }
  }, [enroll, link]);

  const others = passkeys.filter((entry) => !entry.current);
  const closeable = stage === "ready" || stage === "working" || stage === "done";

  const list = (removable: boolean) =>
    passkeys.length > 0 ? (
      <div className="flow-section">
        <span className="flow-label">Passkeys on this account</span>
        <div className="flow-cards">
          {passkeys.map((entry) => (
            <div className="flow-card-item" key={entry.domain}>
              <div className="flow-card-row">
                <div className="flow-card-info">
                  <span className="flow-card-name">
                    {entry.domain}
                    {entry.current ? <span className="flow-tag">This address</span> : null}
                  </span>
                  <span className="flow-card-meta">Added {day(entry.created_at)}</span>
                </div>
                {removable ? (
                  confirming === entry.domain ? (
                    <div className="flow-menu-actions">
                      <FlowButton
                        variant="danger"
                        size="small"
                        busy={removing === entry.domain}
                        onClick={() => void remove(entry.domain)}
                      >
                        Remove
                      </FlowButton>
                      <FlowButton
                        variant="quiet"
                        size="small"
                        disabled={removing !== null}
                        onClick={() => setConfirming(null)}
                      >
                        Keep
                      </FlowButton>
                    </div>
                  ) : (
                    <FlowButton variant="quiet" size="small" disabled={removing !== null} onClick={() => setConfirming(entry.domain)}>
                      Remove
                    </FlowButton>
                  )
                ) : null}
              </div>
            </div>
          ))}
        </div>
      </div>
    ) : null;

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("later")}>
      {stage === "loading" ? <FlowCard title="Your passkey" lede="Checking this address…" /> : null}

      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Ask your assistant for a fresh one."} /> : null}

      {stage === "ready" ? (
        <FlowCard
          title="Create your passkey"
          lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves every payment — no password needed."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          {others.length > 0 ? (
            <p className="flow-help">
              You already have a passkey on {others.map((entry) => entry.domain).join(", ")}. A passkey only works on the address it
              was made on, so create one for this address too.
            </p>
          ) : null}
          <FlowButtons>
            <FlowButton onClick={() => void enroll()}>Create your passkey</FlowButton>
            <FlowButton variant="quiet" onClick={() => setStage("later")}>
              Maybe later
            </FlowButton>
          </FlowButtons>
          {list(false)}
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
        <FlowCard
          title="Passkey is ready"
          lede="Your fingerprint, Face ID or screen lock now approves your payments on this address."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <FlowDone title={enrolledAt && enrolledAt < Date.now() - 60_000 ? "Passkey already set up" : "Passkey set up"}>
            {enrolledAt && enrolledAt < Date.now() - 60_000
              ? `This address was set up on ${day(enrolledAt)}. Nothing else to do.`
              : "Nothing else to do here. Your assistant can ask for an approval whenever it needs one."}
          </FlowDone>
          {list(true)}
          <p className="flow-help">Removing a passkey asks for a passkey on this address first. Keep at least one you can reach.</p>
          {confirmReplace ? (
            <div className="flow-section">
              <span className="flow-label">Replace the passkey on this address</span>
              <p className="flow-help">
                This removes the passkey saved for {here} and asks you to create a new one. Passkeys on other addresses are not touched.
              </p>
              <FlowButtons>
                <FlowButton variant="danger" busy={replacing} onClick={() => void replace()}>
                  Replace passkey
                </FlowButton>
                <FlowButton variant="quiet" disabled={replacing} onClick={() => setConfirmReplace(false)}>
                  Keep it
                </FlowButton>
              </FlowButtons>
            </div>
          ) : (
            <FlowButton variant="quiet" size="small" onClick={() => setConfirmReplace(true)}>
              Can&apos;t use this passkey? Replace it on this address
            </FlowButton>
          )}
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
