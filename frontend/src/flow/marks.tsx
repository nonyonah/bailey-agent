import { useId } from "react";

/**
 * The marks the flow cards show beside a recipient and a total: the chain that
 * settles the transfer, and the asset it moves.
 *
 * Every one is inline SVG. These cards are opened from a chat on a slow phone,
 * often on a network that blocks a CDN, and a missing logo there is a broken
 * looking page — so nothing here is fetched.
 */

/** The chain, round, as each chain draws itself. */
export function ChainMark({ chain, className }: { chain: "base" | "solana"; className?: string }) {
  const gradient = useId();

  if (chain === "base") {
    // Base draws itself as a blue circle with a white band leaving it: the band
    // is clipped by the circle, not drawn short of it.
    const clip = `${gradient}-clip`;
    return (
      <svg viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
        <defs>
          <clipPath id={clip}>
            <circle cx="16" cy="16" r="16" />
          </clipPath>
        </defs>
        <circle cx="16" cy="16" r="16" fill="#0052ff" />
        <g clipPath={`url(#${clip})`}>
          <rect x="15.6" y="12.4" width="20" height="7.2" rx="0.6" fill="#fff" />
        </g>
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#9945ff" />
          <stop offset="1" stopColor="#14f195" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradient})`}
        d="m23.8764 18.0313-3.962 4.1393a.9201.9201 0 0 1-.306.2106.9407.9407 0 0 1-.367.0742H.4599a.4689.4689 0 0 1-.2522-.0733.4513.4513 0 0 1-.1696-.1962.4375.4375 0 0 1-.0314-.2545.4438.4438 0 0 1 .117-.2298l3.9649-4.1393a.92.92 0 0 1 .3052-.2102.9407.9407 0 0 1 .3658-.0746H23.54a.4692.4692 0 0 1 .2523.0734.4531.4531 0 0 1 .1697.196.438.438 0 0 1 .0313.2547.4442.4442 0 0 1-.1169.2297zm-3.962-8.3355a.9202.9202 0 0 0-.306-.2106.941.941 0 0 0-.367-.0742H.4599a.4687.4687 0 0 0-.2522.0734.4513.4513 0 0 0-.1696.1961.4376.4376 0 0 0-.0314.2546.444.444 0 0 0 .117.2297l3.9649 4.1394a.9204.9204 0 0 0 .3052.2102c.1154.049.24.0744.3658.0746H23.54a.469.469 0 0 0 .2523-.0734.453.453 0 0 0 .1697-.1961.4382.4382 0 0 0 .0313-.2546.4444.4444 0 0 0-.1169-.2297zM.46 6.7225h18.7815a.9411.9411 0 0 0 .367-.0742.9202.9202 0 0 0 .306-.2106l3.962-4.1394a.4442.4442 0 0 0 .117-.2297.4378.4378 0 0 0-.0314-.2546.453.453 0 0 0-.1697-.196.469.469 0 0 0-.2523-.0734H4.7596a.941.941 0 0 0-.3658.0745.9203.9203 0 0 0-.3052.2102L.1246 5.9687a.4438.4438 0 0 0-.1169.2295.4375.4375 0 0 0 .0312.2544.4512.4512 0 0 0 .1692.196.4689.4689 0 0 0 .2518.0739z"
      />
    </svg>
  );
}

/** The asset, per chain: USDC is one mark everywhere, ETH and SOL are not. */
export function AssetMark({
  chain,
  asset,
  className,
}: {
  chain: "base" | "solana";
  asset: "usdc" | "native";
  className?: string;
}) {
  if (asset === "usdc") {
    return (
      <svg viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
        <circle cx="16" cy="16" r="16" fill="#2775ca" />
        <path
          fill="#fff"
          d="M20.6 18.2c0 1.7-1.3 2.7-3.5 2.9v1.6c0 .2-.2.4-.4.4h-1.1c-.2 0-.4-.2-.4-.4v-1.6c-2.3-.2-3.4-1.4-3.7-2.9 0-.2.1-.4.4-.4h1.4c.2 0 .3.1.4.3.3.9 1 1.5 2.3 1.5 1.1 0 1.9-.5 1.9-1.4 0-1-.6-1.3-2.2-1.6-2.5-.4-3.6-1.2-3.6-3 0-1.5 1.2-2.5 3.1-2.7V8.4c0-.2.2-.4.4-.4h1.1c.2 0 .4.2.4.4v1.5c2.1.2 3 1.3 3.3 2.7 0 .2-.2.4-.4.4h-1.2c-.2 0-.3-.1-.4-.3-.3-.8-1-1.3-2-1.3-1.1 0-1.8.5-1.8 1.2 0 .8.5 1.1 2.2 1.4 2.4.4 3.7 1.2 3.7 3.1Z"
        />
      </svg>
    );
  }

  if (chain === "base") {
    return (
      <svg viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
        <circle cx="16" cy="16" r="16" fill="#eef0f3" />
        <path fill="#3c4048" d="M16 6.5 9.9 15.8 16 19.4l6.1-3.6L16 6.5Zm0 14.4-6.1-3.6L16 25.5l6.1-8.2-6.1 3.6Z" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`sol-${chain}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#9945ff" />
          <stop offset="1" stopColor="#14f195" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill="#0f1116" />
      <path fill={`url(#sol-${chain})`} d="M21.5 10.4H10.8a.7.7 0 0 0-.5.2l-1.7 1.8c-.2.2 0 .5.3.5h10.7a.7.7 0 0 0 .5-.2l1.7-1.8c.2-.2 0-.5-.3-.5Zm0 5.2H10.8a.7.7 0 0 0-.5.2l-1.7 1.8c-.2.2 0 .5.3.5h10.7a.7.7 0 0 0 .5-.2l1.7-1.8c.2-.2 0-.5-.3-.5Zm-10.7 5.2h10.7a.7.7 0 0 1 .5.2l1.7 1.8c.2.2 0 .5-.3.5H12.7a.7.7 0 0 1-.5-.2l-1.7-1.8c-.2-.2 0-.5.3-.5Z" />
    </svg>
  );
}
