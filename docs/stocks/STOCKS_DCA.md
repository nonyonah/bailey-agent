# Stock DCA on Base

Bailey buys Coinbase's tokenized stocks with USDC, once or on a schedule, inside
caps it enforces in code. Built for Base's Stocks Maxxing season (Agentic Stock
Finance track), and usable by anyone: the same actions are an HTTP API, an MCP
server, and chat commands in iMessage.

## What it does

- Reads the live tokenized-stock catalogue from Coinbase (keyless, ten-minute
  cache, every page) and Base's registry addresses.
- Buys one stock with USDC: `mainnet` swaps through an aggregator from the agent's
  Privy wallet; `sepolia` is a mock that writes a fake fill and signs nothing.
- Runs DCA plans (`daily` / `weekly`) from the commerce worker's existing tick.
- A plan carries a rule. `always` buys every run; `dip` buys only when the token
  is under its own trailing average by a set percentage, judged against a price
  history the worker keeps — and a plan that holds back records why, with the
  price and the average it compared.
- Prices the portfolio from what was actually paid and the last price seen, so a
  person can ask how their investments are doing and get arithmetic, not vibes.
- Refuses any buy that breaks a rule, in plain words, and records every attempt —
  bought, refused or failed — with its reason and transaction hash.

## When a plan buys

| Rule | What it does |
| --- | --- |
| `always` (default) | buys on the schedule, inside the caps |
| `dip` | buys only when the token is at least `dip_pct` (default 3) under its trailing average over `window_days` (default 7), once it has `min_samples` observations |

The worker samples a price every fifteen minutes for every symbol an active plan
watches (`STOCKS_PRICE_INTERVAL_SECONDS`), keeps thirty days of them, and writes
each decision to the attempt log. A dip plan that has seen too little of the
market says so — `only 6 of 24 price samples in the last 7 days; the plan waits
before it judges a dip` — rather than buying on a guess, and one that is close but
not close enough says `AAPLc is 1% under its 7-day average of 231.10 USDC; this
plan buys at 3%`.

On the mock network the posted price is one token per USDC, so a dip plan can
never trigger there; that is the correct behaviour, and it is why the demo shows a
held-back run.

## The rules, all enforced in code

| Ceiling | Source | Default |
| --- | --- | --- |
| Global kill switch | `STOCKS_ENABLED` | off |
| Hard cap per buy | `MAX_MAINNET_USD_PER_BUY` | 5.00 USDC |
| Per-buy limit | `STOCKS_PER_BUY_USD` | 2.00 USDC |
| Rolling weekly limit | `STOCKS_WEEKLY_USD` | 10.00 USDC |
| Symbol allowlist | `STOCKS_SYMBOLS` (empty = any listed stock) | empty |
| Slippage | `STOCKS_SLIPPAGE_BPS` | 100 |

The hard cap wins over the per-buy limit, so no account configuration can raise
it. `NETWORK` chooses `sepolia` (mock) or `mainnet`. A scheduled run inside the
limits buys without asking; anything outside them is refused and the plan
advances anyway, so a broken plan cannot spin a buy every tick.

## Run the mock flow end to end

```sh
cd commerce
node --experimental-strip-types scripts/stocks-demo.ts
```

It reads the real catalogue, resolves `AAPL` to `AAPLc`, buys 2.00 USDC at the
mock price of one token per USDC, creates a weekly plan, runs the scheduler with
the clock moved forward, then shows both refusals — above the per-buy cap, and
past the weekly cap:

```
resolved AAPL -> AAPLc (0xb200000000000000000000C2e324d24d7eEcd1fb)
buy: 2.00 USDC -> 2 AAPLc  id=mock_…  mock=true
plan: pln_… 1.00 USDC weekly (every run)
scheduler: due=1 bought=1 skipped=0 refused=0 failed=0
dip plan: pln_… 1.00 USDC daily (only 3% under its 7-day average)
scheduler: due=1 bought=0 skipped=1 refused=0 failed=0
  AAPLc 1.00 USDC skipped: AAPLc is at its 7-day average of 1.00 USDC; this plan buys at 3%
portfolio:
  AAPLc: 3 tokens, worth 3.00 USDC against 3.00 spent (+0%)
  This week: 3.00 of 10.00 USDC used, 7.00 left.
above the per-buy cap -> refused: this account may buy at most 2.00 USDC at a time; 2.50 was asked for
past the weekly cap -> refused: this account may spend 10.00 USDC a week; 1.00 is left and 2.00 was asked for
```

No keys and no database are needed: it uses a temporary directory and deletes it.

## Run it as a service

```sh
export COMMERCE_DB=/tmp/bailey/commerce.db COMMERCE_USER_SALT=<32+ chars> COMMERCE_APPROVAL_SECRET=<40+ chars>
export COMMERCE_REVIEW_BASE_URL=https://review.example.test
export STOCKS_ENABLED=true NETWORK=sepolia
cd commerce && node --experimental-strip-types scripts/serve.ts     # API
cd commerce && node --experimental-strip-types scripts/worker.ts    # DCA scheduler
```

Routes: `GET /v1/stocks`, `POST /v1/stocks/buy`, `POST|GET /v1/stocks/plans`,
`POST /v1/stocks/plans/:id/cancel`, `GET /v1/stocks/attempts`,
`GET /v1/stocks/positions` (the priced portfolio). A plan takes `rule`, either
`"always"` or `{ "kind": "dip", "dip_pct": 3, "window_days": 7 }`. Every user-scoped call takes `user_ref`, which is
stored only as a salted hash.

## Use it from MCP (judges, or any agent)

The commerce package already ships an MCP server; stocks are now part of it:

```sh
COMMERCE_API_URL=https://commerce.example.test \
COMMERCE_API_KEY=<developer key> \
node --experimental-strip-types src/mcp/server.ts
```

Tools: `list_stocks`, `buy_stock`, `create_dca_plan` (with `rule`, `dip_pct`,
`window_days`), `list_dca_plans`, `cancel_dca_plan`, `stock_portfolio`,
`stock_activity` — alongside the existing shopping tools.
Point any MCP client at it over stdio. The tool descriptions carry the limits, so
a calling model sees the ceilings without reading this file.

## Use it from claude.ai (remote MCP with Clerk)

Clerk publishes an OAuth server for this instance (`/.well-known/oauth-authorization-server`)
but **no dynamic client registration**, so claude.ai needs a client id and secret
you create yourself:

1. In the Clerk dashboard open **OAuth applications** and create one, with
   `https://claude.ai/api/mcp/auth_callback` as the redirect URI and the `openid`,
   `profile` and `email` scopes.
2. Set on the server: `CLERK_ISSUER`, `COMMERCE_MCP_PUBLIC_URL` and
   `COMMERCE_MCP_API_KEY`.
3. In claude.ai add a custom connector pointing at `https://<host>/mcp`, and paste
   the client id and secret from step 1 when it asks.

The endpoint answers `401` with `www-authenticate: Bearer resource_metadata="..."`,
serves that document at `/.well-known/oauth-protected-resource/mcp`, and checks
every token's issuer and signature. A token's `aud` is only checked when
`CLERK_AUDIENCE` names the value Clerk stamps there.

The stdio server needs something on the machine; claude.ai cannot spawn one. The
commerce API also serves the same tools over HTTPS at `/mcp`, with Clerk as the
sign-in, so a browser client — and any judge with a Clerk account — connects with
a URL.

```sh
export COMMERCE_MCP_PUBLIC_URL=https://mcp.example.com   # where /mcp is reachable, https
export CLERK_ISSUER=https://your-instance.clerk.accounts.dev
export CLERK_MCP_AUDIENCE=https://mcp.example.com/mcp    # optional; defaults to the endpoint
export COMMERCE_MCP_API_KEY=<a developer key this server calls itself with, 20+ chars>
cd commerce && node --experimental-strip-types scripts/serve.ts
```

What the endpoint does:

- `GET /.well-known/oauth-protected-resource/mcp` (and the bare path) publishes
  the resource document RFC 9728 asks for, naming Clerk as the authorization
  server, so a client can start the sign-in instead of failing.
- `POST /mcp` without a token answers `401` with
  `WWW-Authenticate: Bearer resource_metadata="…"` — the signal OAuth clients
  need.
- A bearer token is verified against Clerk's published keys, its issuer and its
  audience. The token's subject becomes the person's reference (`clerk:<sub>`),
  so every plan, buy and portfolio belongs to the person who signed in and the
  tools never ask them to identify themselves. An explicit `user_ref` still wins
  when a client acts for someone else.

In Clerk: create the application, then **Agents → MCP servers → Add MCP server**
with the full endpoint (`https://mcp.example.com/mcp`). Clerk turns on audience
claims and client-metadata registration for that server; leave "allow public
clients to connect" on unless the connector you use supports client metadata
documents.

In claude.ai: **Settings → Connectors → Add custom connector**, paste the same
URL, and sign in through Clerk when it prompts. The eleven tools then appear in
a chat.

### Hosting it

`scripts/mcp-http.ts` serves that endpoint on its own port, so publishing the
port exposes the Clerk-guarded tools and nothing else — the commerce API stays on
loopback and the endpoint reaches it with a server-side key:

```sh
COMMERCE_MCP_PUBLIC_URL=https://mcp.example.com COMMERCE_MCP_PORT=8790 \
CLERK_ISSUER=https://….clerk.accounts.dev COMMERCE_MCP_API_KEY=… \
COMMERCE_API_URL=http://127.0.0.1:8787 \
node --experimental-strip-types scripts/mcp-http.ts
```

### The database

State is Postgres: `COMMERCE_DATABASE_URL=postgres://…`. That is not a preference,
it is what a scale-to-zero host demands — the filesystem it gives you is gone
between messages, and a DCA plan has to outlive the instance that took it. A local
path in `COMMERCE_DB` still works for development: it runs the same SQL through
PGlite, Postgres compiled to WebAssembly, so a laptop test and the deployed server
agree on types, constraints and `ON CONFLICT`. `commerce/render.yaml` provisions a
free Render web service plus a free Postgres in one blueprint; the service sleeps
after fifteen minutes idle and wakes on the next request.

On the Instabox box this runs as `bailey-mcp-http.service` with the port
published (`instabox port publish box-1dcd5f 8790 --name bailey-mcp`), which keeps
the same URL across restarts. The URL answers only while the machine runs, so a
box with an idle auto-suspend will drop a judge's connector until it wakes.

## Chat commands

`bailey_stocks` teaches the assistant: `stocks` (what is available), `buy 2 AAPL`
(one buy now), `dca AAPL 5 weekly` (a plan), `dca AAPL 5 weekly dip 3` (a plan
that waits for a dip), `plans`, `portfolio` (what is held, what it cost, what it
is worth), and `cancel <id>`. Every attempt, skipped ones included, is readable
with `attempts`.

## Mainnet

A mainnet buy is a real swap. `commerce/src/stocks/buy.ts` prices it through
KyberSwap (keyless) or 0x (when `ZEROX_API_KEY` is set — 0x refuses keyless
requests today), approves USDC to the router only when the allowance is short,
then signs through `integrations/privy/send-stock-swap.mjs`, which accepts only
Base mainnet, only this service's routers, and only fixed call shapes. Point
`STOCKS_SIGNER_SCRIPT` at it and set `PRIVY_STOCK_WALLET_ID`; without a signer,
mainnet refuses in plain words and the mock still works.

Mainnet mutations (`buy`, plan create, plan cancel) require the person's
approval: a timestamped HMAC over the canonical request, sent as
`x-approval-signature`, the same shape the order approval flow uses. The mock
network deliberately skips it so a first run needs no wallet.

## Both rails in one place

`chain` is the only difference: `base` fills through Coinbase's tokens, `solana`
through Jupiter with CoinGecko's catalogue and gate. Every response says which
one ran — `buy.chain`, `plan.chain`, `attempt.chain` — so a client feeding both
never has to remember what it asked for.

- The review-site page that mints that approval for stocks (the passkey ceremony
  itself already exists in `bailey/payment_service/passkeys.py`; wiring a
  `stock_plan` proposal kind to it is the next step).
- Selling. Plans buy only; nothing is ever sold without being asked.
