
/**
 * The pieces the three flow cards are built from: the card, its buttons, the
 * details panel, and the marks for a chain and the asset it moves.
 *
 * They are small on purpose. A card that only has to show one decision should not
 * carry a design system's worth of options, and every variation here is one the
 * three screens actually use.
 */

export function FlowCard({
  title,
  lede,
  children,
  tall = false,
}: {
  title: string;
  lede?: string;
  children?: React.ReactNode;
  tall?: boolean;
}) {
  return (
    <section className="flow-card" data-tall={tall ? "true" : "false"} aria-live="polite">
      <div className="flow-stack">
        <h1 className="flow-title" id="flow-title">
          {title}
        </h1>
        {lede ? <p className="flow-lede">{lede}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function FlowButtons({ children }: { children: React.ReactNode }) {
  return <div className="flow-buttons">{children}</div>;
}

export function FlowButton({
  variant = "primary",
  size = "default",
  type = "button",
  onClick,
  disabled,
  busy = false,
  children,
}: {
  variant?: "primary" | "quiet" | "danger";
  size?: "default" | "small";
  type?: "button" | "submit";
  onClick?: () => void;
  disabled?: boolean;
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type={type}
      className="flow-button"
      data-variant={variant}
      data-size={size}
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <span className="flow-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

/** One inset panel of labelled facts, in the order a person reads them. */
export function FlowDetail({
  children,
  aside,
}: {
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <div className="flow-detail">
      {children}
      {aside}
    </div>
  );
}

export function FlowProblem({ children }: { children: React.ReactNode }) {
  return (
    <p className="flow-problem" role="status">
      {children}
    </p>
  );
}

export function FlowDone({
  title,
  children,
}: {
  title?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flow-done">
      <div className="flow-done-row">
        <span className="flow-check" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
        </span>
      </div>
      {title ? (
        <p className="flow-value" style={{ fontSize: 16, lineHeight: "20px", fontWeight: 600 }}>
          {title}
        </p>
      ) : null}
      {children ? <p className="flow-help" style={{ maxWidth: "30ch" }}>{children}</p> : null}
    </div>
  );
}

