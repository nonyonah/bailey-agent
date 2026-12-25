import { useCallback, useEffect, useState } from "react";
import { FlowButton, FlowButtons, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";

/**
 * The link a person opens to sign in to Konga themselves.
 *
 * The password is typed here, straight into Konga's own form by Bailey's
 * browser, and never stored or shown in chat. A one-time code Konga asks for is
 * answered on this same link.
 */
type Stage = "loading" | "closed" | "form" | "working" | "code" | "done" | "cancelled";

const tokenFromPath = () => {
  const match = /^\/signin\/konga\/([a-f0-9]{32})\/?$/.exec(window.location.pathname);
  return match?.[1] ?? "";
};

export function KongaSigninPage() {
  const token = tokenFromPath();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");

  useEffect(() => {
    document.title = "Sign in to Konga";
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
        const response = await fetch(`/signin/konga/${token}/data`, { headers: { accept: "application/json" } });
        const body = (await response.json()) as { message?: string };
        if (!live) return;
        if (!response.ok) {
          setProblem(body.message ?? "This sign-in link has expired. Ask Bailey for a new one.");
          setStage("closed");
          return;
        }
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
  }, [token]);

  const submit = useCallback(
    async (payload: { username?: string; password?: string; code?: string }) => {
      setStage("working");
      setProblem(null);
      try {
        const response = await fetch(`/signin/konga/${token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const body = (await response.json()) as { signed_in?: boolean; needs_code?: boolean; message?: string };
        if (!response.ok) {
          setProblem(body.message ?? "Konga did not sign in. Check the details and try again.");
          setStage(payload.code ? "code" : "form");
          return;
        }
        if (body.needs_code) {
          setPassword("");
          setStage("code");
          return;
        }
        setPassword("");
        setCode("");
        setStage("done");
      } catch {
        setProblem("Bailey could not be reached. Try again in a moment.");
        setStage(payload.code ? "code" : "form");
      }
    },
    [token],
  );

  const closeable = stage === "form" || stage === "code";

  return (
    <FlowShell dismissible={closeable} onDismiss={() => setStage("cancelled")}>
      {stage === "loading" ? <FlowCard title="Sign in to Konga" lede="Reading the link…" /> : null}

      {stage === "closed" ? <FlowCard title="This link is closed" lede={problem ?? "Ask Bailey for a new one."} /> : null}

      {stage === "form" ? (
        <FlowCard
          title="Sign in to Konga"
          lede="Bailey signs in for you and keeps the session. Your password is never stored or shown in chat."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <form
            className="flow-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void submit({ username: username.trim(), password });
            }}
          >
            <label className="flow-field">
              <span className="flow-label">Email or phone</span>
              <span className="flow-input-shell">
                <input
                  className="flow-input"
                  type="text"
                  name="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Email address or phone number"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  required
                />
              </span>
            </label>
            <label className="flow-field">
              <span className="flow-label">Password</span>
              <span className="flow-input-shell">
                <input
                  className="flow-input"
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  placeholder="Konga password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
              </span>
            </label>
            <FlowButtons>
              <FlowButton type="submit" disabled={username.trim() === "" || password === ""}>
                Sign in
              </FlowButton>
              <FlowButton variant="quiet" onClick={() => setStage("cancelled")}>
                Cancel
              </FlowButton>
            </FlowButtons>
          </form>
        </FlowCard>
      ) : null}

      {stage === "code" ? (
        <FlowCard title="Enter the code Konga sent" lede="Konga asked for a one-time code to finish signing in.">
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          <form
            className="flow-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void submit({ code: code.trim() });
            }}
          >
            <label className="flow-field">
              <span className="flow-label">One-time code</span>
              <span className="flow-input-shell">
                <input
                  className="flow-input"
                  type="text"
                  name="code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="Code from Konga"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  required
                />
              </span>
            </label>
            <FlowButtons>
              <FlowButton type="submit" disabled={code.trim() === ""}>
                Verify
              </FlowButton>
              <FlowButton variant="quiet" onClick={() => setStage("cancelled")}>
                Cancel
              </FlowButton>
            </FlowButtons>
          </form>
        </FlowCard>
      ) : null}

      {stage === "working" ? (
        <FlowCard title="Signing in to Konga" lede="Bailey is signing in with the details you entered.">
          <FlowButtons>
            <FlowButton busy disabled>
              Signing in
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "done" ? (
        <FlowCard title="Signed in to Konga" lede="Nothing else to do here.">
          <FlowDone>Konga is connected. Go back to the chat and tell Bailey to continue.</FlowDone>
          <FlowButtons>
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}

      {stage === "cancelled" ? (
        <FlowCard title="Nothing was signed in" lede="Konga is not connected unless you open the link again.">
          <FlowButtons>
            <FlowButton onClick={() => setStage("form")}>Go back</FlowButton>
          </FlowButtons>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
