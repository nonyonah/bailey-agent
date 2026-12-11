# Long Tail submission

Coingecko API × Superteam · Trading & Financial Markets track · built 1–11 December 2026.

## The new feature, and why it is separate

Bailey already buys tokenized stocks on Base: repayments nothing, plans with dip
rules, weekly caps, an approval link, and an MCP server an agent can call. That
work predates this hackathon and is described in
[docs/stocks/STOCKS_DCA.md](../stocks/STOCKS_DCA.md).

Everything below was built **after 1 December** for this hackathon, as a separate
rail that shares the plan engine and nothing else:

- `commerce/src/stocks/coingecko.ts` — the catalogue, the mint resolution and the
  pool-depth read, all from Coingecko.
- `commerce/src/stocks/jupiter.ts` — quotes and swap transactions from Jupiter.
- `commerce/src/stocks/solana.ts` — confirmations and the amounts they moved.
- `commerce/src/stocks/solanabuy.ts` — the buy, with its own gates.
- `commerce/src/mcp/oauth.ts`, `commerce/src/mcp/http.ts` — a remote MCP endpoint
  that registers its own OAuth clients, so a person connects from claude.ai or
  ChatGPT in one click.
- `commerce/src/api/server.ts` — a `chain` parameter on every stock route.

## What it does

A person says, in chat or through an MCP client, "put $2 into Apple every Friday,
but only when it is 3% below its own average". Bailey:

1. Resolves **Apple** to a Solana mint through Coingecko's `xstocks-ecosystem`
   category and its platform map — `apple-xstock` → `Xsbeh…` — so the token it
   trades is the one Coingecko identifies, not a ticker typed by a model.
2. Refuses the trade if the pools under that mint hold less than $10,000, or if
   the buy would be more than 1% of them. (Live example: AAPLX carries roughly
   $460,000 of pool depth across its pools, so a $2 buy clears the gate easily.)
3. Prices the run from Coingecko's onchain pool price, applies the plan's rule
   against the price history Bailey has recorded, and records the reason either
   way.
4. Quotes through Jupiter, checks the price impact against a 1% ceiling, and only
   then asks the signing wallet for anything.
5. Reads the fill back from the chain's own token balances and records it, or
   records the failure with the reason.

Every number a person sees traces to one of those calls. Nothing is estimated.

## How it uses Coingecko data

| Call | What it decides |
| --- | --- |
| `/coins/markets?category=xstocks-ecosystem` | Which tokenized stocks exist, what they cost, how much trades. The catalogue is not shipped in the repo. |
| `/coins/list?include_platform=true` | The Solana mint for each company — the address is the only thing that decides what gets bought. |
| `/onchain/networks/solana/tokens/{mint}` | Pool reserve, 24h volume and the mint's decimals. The gate and the price. |
| `/onchain/networks/solana/tokens/{mint}/pools` | Which pool is deepest, for the answer a person reads. |

Adding an issuer — Ondo, BackStocks, PreStocks — is one environment variable,
because they are categories Coingecko already publishes.

## How it uses Solana

- Every buy is a Solana transaction: a Jupiter route from USDC to the stock's
  mint, signed by a Privy-held Solana wallet and confirmed on mainnet.
- The amount recorded comes from `getTransaction`'s token balances for that wallet
  and mint, before and after — the chain confirms the swap, not the API.
- A signature the cluster has not confirmed is reported as an unknown outcome,
  never as a fill.

## How to try it, in one minute

```sh
B=https://bailey-agent.onrender.com
K=$(curl -s -X POST $B/v1/signup -H 'content-type: application/json' -d '{"name":"judge"}' | jq -r .api_key)
curl -s "$B/v1/stocks?chain=solana" -H "x-api-key: $K" | jq '.solana.stocks[0:5]'
curl -s -X POST "$B/v1/stocks/buy" -H "x-api-key: $K" -H 'content-type: application/json' \
  -d '{"user_ref":"judge","symbol":"AAPLx","amount":"2.00","chain":"solana"}' | jq
```

From an MCP client, add `https://bailey-agent.onrender.com/mcp` as a connector:
it registers itself and signs the person in as a guest, with no account.

## What is real and what is mock, stated plainly

The deployment runs with `NETWORK=sepolia`, on purpose: a judge should be able to
try the whole product without being asked to fund a wallet. So:

- **Real:** the catalogue, the prices, the mints, the pool depths, the gates, the
  caps, the plans, the dip rules, the portfolio, the refusals, and the Jupiter
  quotes the buy makes before it stops.
- **Mock:** the fill. On the mock network no transaction is signed, the attempt id
  is prefixed `mock_`, the response carries `mock: true` and `explorerUrl: null`,
  and the reason says "nothing was signed". A mock fill is priced at the live
  Coingecko pool price so the numbers mean something, but it is not a purchase.
- **A live fill** needs `NETWORK=mainnet`, a funded Solana wallet
  (`PRIVY_SOLANA_WALLET_ID`) and the same `MAX_MAINNET_USD_PER_BUY=5` ceiling that
  no configuration can raise.

## What is not built

- Selling. Plans buy only.
- Per-user wallets. Fills come from one operator wallet today; a wallet per person
  needs funding, which is an on-ramp, not a client.
- The review-site ceremony for approving a mainnet plan.
