import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The shell the flow cards live in: a dialog on a wide screen, a bottom sheet on
 * a phone, and the same card inside both.
 *
 * A sheet people can pull is a sheet they trust, so the drag is real: the sheet
 * follows the finger, snaps back under its threshold, and leaves when the gesture
 * says so. Every way out calls `onDismiss`, which each page answers with its own
 * safe state — closing an approval never approves anything.
 */
export function FlowShell({
  children,
  onDismiss,
  dismissible = true,
}: {
  children: React.ReactNode;
  onDismiss: () => void;
  /** The one state a page will not let you leave by dragging, if it has one. */
  dismissible?: boolean;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const drag = useRef<{ startY: number; startedAt: number; pointerId: number } | null>(null);

  const dismiss = useCallback(() => {
    if (leaving) return;
    setLeaving(true);
    // Let the exit finish before the page swaps to its own closed state.
    window.setTimeout(onDismiss, 180);
  }, [leaving, onDismiss]);

  // Focus moves into the dialog once, when it opens. Doing it on every render
  // would pull focus out of whatever field the person is typing in — on a phone
  // that closes the keyboard at the first keystroke.
  useEffect(() => {
    dialog.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dismissible) dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismiss, dismissible]);

  const grab = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dismissible) return;
    drag.current = { startY: event.clientY, startedAt: performance.now(), pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const pull = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    setOffset(Math.max(0, event.clientY - drag.current.startY));
  };

  const release = (event: React.PointerEvent<HTMLDivElement>) => {
    const started = drag.current;
    if (!started || started.pointerId !== event.pointerId) return;
    drag.current = null;
    const moved = Math.max(0, event.clientY - started.startY);
    const speed = moved / Math.max(1, performance.now() - started.startedAt);
    if (moved > 96 || speed > 0.5) {
      dismiss();
      return;
    }
    setOffset(0);
  };

  return (
    <div className="flow" data-leaving={leaving ? "true" : "false"}>
      <div className="flow-scrim" onClick={dismissible ? dismiss : undefined} aria-hidden="true" />
      <div
        className="flow-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="flow-title"
        tabIndex={-1}
        ref={dialog}
        style={offset > 0 ? { transform: `translateY(${offset}px)`, transition: "none" } : undefined}
      >
        <div
          className="flow-grip"
          onPointerDown={grab}
          onPointerMove={pull}
          onPointerUp={release}
          onPointerCancel={release}
          aria-hidden="true"
        >
          <span />
        </div>
        {children}
      </div>
    </div>
  );
}
