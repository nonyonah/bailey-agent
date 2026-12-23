/**
 * The 24-hour window.
 *
 * WhatsApp lets a business send free-form text only while a person has written
 * in the last 24 hours. Past that, the only message that may go out is a
 * template the person's phone has already accepted. The window is measured from
 * the last inbound message, and nothing but an inbound message opens it again.
 */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

export function windowOpen(lastInboundAt: number | null | undefined, now: number): boolean {
  if (lastInboundAt === null || lastInboundAt === undefined) return false;
  return now - lastInboundAt < WINDOW_MS;
}

/** When the window the person's last message opened closes, or null if none is open. */
export function windowClosesAt(lastInboundAt: number | null | undefined): number | null {
  if (lastInboundAt === null || lastInboundAt === undefined) return null;
  return lastInboundAt + WINDOW_MS;
}
