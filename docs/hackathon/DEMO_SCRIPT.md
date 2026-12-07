# Demo video — three minutes, one take if possible

Record the phone (iMessage thread with Bailey) and the terminal side by side, or screen
record the phone with the terminal inset. Speech before touch: say what you're asking,
then ask it.

## 0:00 — the problem (15s)

"Prices live in dashboards and trading apps. I wanted to ask a question in the app I
already use — iMessage — and get a straight answer in naira."

## 0:15 — price in naira (30s)

Ask: **"What's SOL and BTC in naira right now?"**
Show the reply: `SOLANA ₦83,124 (-0.48% 24h) · $61.33`, `BITCOIN ₦64,531,868 (+2.70%)`, and
the CoinGecko attribution line.

Say: "That's a live call, not a memory — the tool is cached for 45 seconds so a
conversation can't exhaust the API plan."

## 0:45 — market context (30s)

Ask: **"What's moving today?"** then **"Is SOL up this week?"**
Show the movers list and the 7-day change with high and low.

## 1:15 — the wallet (45s)

Ask: **"Value this Solana wallet: <address>"**
Explain: balances come from `getTokenAccountsByOwner`, prices come from one batched
CoinGecko call, and the total is in naira and dollars.

## 2:00 — it acts without being asked (45s)

Ask: **"Tell me when SOL goes above ₦100,000."**
Show the confirmation, then cut to the terminal: `journalctl -u bailey-alerts.service`
showing the check run, and the alert message arriving in iMessage.

Say: "The alert isn't a notification I subscribed to in an app — the assistant owns the
check. It runs every five minutes, prices through CoinGecko, and messages me."

## 2:45 — close (15s)

"It's also an MCP server, so any agent can call these tools: price, chart, trending,
wallet, alerts — with the same numbers and the same attribution."

## Before you record

- `systemctl is-active bailey-gateway` — the chat side is up.
- `systemctl list-timers bailey-alerts.timer` — the alert timer is armed.
- Do one warm-up ask off camera so the first reply isn't slow.
- Have the wallet address pasted in a note so you aren't typing it live.
- 1080p, phone audio close, no background music.
