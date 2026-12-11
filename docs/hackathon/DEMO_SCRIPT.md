# The three-minute video

Superteam wants a demo under three minutes. This is the script I would shoot,
with what to have on screen for each beat. It is honest about the mock, because a
judge who catches a mock presented as a purchase takes the entry out of the
running, and because the honest version is the stronger story: the limits are the
product.

## Before you hit record

- claude.ai open with the connector added (`https://bailey-agent.onrender.com/mcp`),
  a fresh guest session, and this chat empty.
- A browser tab on `https://bailey-agent.onrender.com/v1/stocks?chain=solana`,
  signed in with a key from `POST /v1/signup`.
- A terminal with the one-line curl buy ready.
- `https://www.coingecko.com/en/coins/apple-xstock` open in a third tab, so the
  numbers on screen can be checked against the source live.

## 0:00–0:20 — what it is

> "Bailey is an agent that buys tokenized stocks on a schedule, under limits it
> cannot argue with. This week I gave it a second venue: Solana, priced and
> gated by Coingecko."

Show the CoinGecko tab: Apple xStock, its price, its pools.

## 0:20–0:50 — the catalogue is Coingecko's

In the API tab, show `/v1/stocks?chain=solana` returning 107 names with mints.
Say: "That list is not in my repo. It's Coingecko's `xstocks-ecosystem` category,
resolved to Solana mints through their platform map — which is why the address
Bailey trades is the one Coingecko identifies, not a ticker a model typed."

## 0:50–1:40 — the buy, through the agent

In claude.ai, type: *"Buy $2 of AAPLX on Solana."*

Walk the response on screen: `mock: true`, the pool depth (~$460k), the amount
(~0.0058 AAPLX), no explorer link, and the reason string: "mock buy on Solana at
the CoinGecko pool price; no transaction was sent."

Say: "This deployment is on the mock network on purpose — a judge shouldn't have
to fund a wallet. The price is real, the pool is real, the route is real; the
signature isn't. The id says `mock` so nobody can mistake it."

## 1:40–2:10 — the refusal that matters

Type: *"Buy $50 of AAPLX."*

Show the refusal naming the $5 operator ceiling and the $2 per-buy cap.

Say: "The model doesn't decide this. The cap is code, checked before a quote is
made, and the refusal is written to the ledger with its reason — so 'why didn't
it buy?' always has an answer."

## 2:10–2:40 — the plan

Type: *"Create a weekly $2 plan for NVDAx, only when it's 3% below its 7-day
average."* Then *"show my plans"* and *"show my portfolio"*.

Say: "A plan carries a strategy, not just a schedule. It samples the price, judges
it against its own trailing average, and when it holds back it says why. The
portfolio is priced from the same Coingecko data the buy used."

## 2:40–3:00 — honest close

> "Two venues, one set of limits: Base through Coinbase's tokenized stocks, Solana
> through Jupiter, both gated by Coingecko's data. The next step is a wallet per
> person instead of one operator wallet — that needs an on-ramp, not a client."

## Do not say

- "It bought Apple stock." It produced a labelled mock fill.
- "Guaranteed", "returns", "profit". No performance claims anywhere.
- Any number you have not shown on screen.
