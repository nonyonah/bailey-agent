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
- Refuses any buy that breaks a rule, in plain words, and records every attempt —
  bought, refused or failed — with its reason and transaction hash.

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
buy: 2.00 USDC -> 2.0 AAPLc  id=mock_…  mock=true
scheduler: due=1 bought=1 refused=0 failed=0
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
`GET /v1/stocks/positions`. Every user-scoped call takes `user_ref`, which is
stored only as a salted hash.

## Use it from MCP (judges, or any agent)

The commerce package already ships an MCP server; stocks are now part of it:

```sh
COMMERCE_API_URL=https://commerce.example.test \
COMMERCE_API_KEY=<developer key> \
node --experimental-strip-types src/mcp/server.ts
```

Tools: `list_stocks`, `buy_stock`, `create_dca_plan`, `list_dca_plans`,
`cancel_dca_plan`, `stock_activity` — alongside the existing shopping tools.
Point any MCP client at it over stdio. The tool descriptions carry the limits, so
a calling model sees the ceilings without reading this file.

## Chat commands

`bailey_stocks` teaches the assistant five phrasings: `stocks` (what is
available), `buy 2 AAPL` (one buy now), `dca AAPL 5 weekly` (a plan), `plans`,
and `cancel <id>`. Every attempt is readable with `attempts`.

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

## Not built yet

- The review-site page that mints that approval for stocks (the passkey ceremony
  itself already exists in `bailey/payment_service/passkeys.py`; wiring a
  `stock_plan` proposal kind to it is the next step).
- Selling. Plans buy only; nothing is ever sold without being asked.
