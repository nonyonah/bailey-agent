# Stock DCA on Solana

The same plans, the same caps, the same approval link — a second rail that fills
on Solana instead of Base. This is the Long Tail build: the catalogue, the price
and the pool a buy must survive all come from CoinGecko, and the fill comes from
Jupiter.

## Why a second rail

Base's rail buys Coinbase's tokenized stocks (`AAPLc`), which exist on one chain
and one issuer. Solana carries several issuers — xStocks, Backpack, Ondo,
PreStocks — and Jupiter routes all of them, so a person can DCA into the same
company through whichever issuer has the deepest pool that day. CoinGecko is what
makes that possible without shipping a list: it publishes which tokenized
equities exist, on which chain, at which mint, at what price, and how much
liquidity stands behind them.

## The catalogue is a CoinGecko category

`commerce/src/stocks/coingecko.ts` reads `/coins/markets?category=xstocks-ecosystem`
and resolves each coin's Solana mint from `/coins/list?include_platform=true`.
Nothing is hardcoded, so an issuer that lists a new company shows up in the next
catalogue read. `COINGECKO_STOCK_CATEGORIES` adds issuers (`bstocks-ecosystem`,
`ondo-tokenized-assets`, `prestocks-ecosystem`); a deployment that names more than
one gets the same company from several issuers and is asked for the mint when the
ticker is ambiguous.

A person may say `AAPL`, `AAPLx`, `apple-xstock`, or paste the mint. Ambiguity is
refused with the choices, never guessed.

## The gates a Solana buy passes, in order

1. **The spend rules** — the same code as the Base rail: kill switch, per-buy cap,
   weekly cap, symbol allowlist, and `MAX_MAINNET_USD_PER_BUY` as an unraisable
   ceiling.
2. **Pool depth** — CoinGecko's onchain reserve for the mint must be at least
   `SOLANA_MIN_POOL_USD` (default $10,000, floor $5,000), and the buy must be no
   more than 1% of it. Thin pools are refused and the refusal is recorded.
3. **Price impact** — Jupiter's quote must move the price less than
   `SOLANA_MAX_IMPACT_PCT` (default 1%, ceiling 2%).
4. **The signer** — only then is a wallet asked anything.

Every refusal lands in `stock_attempts` with its reason, so "why didn't it buy?"
always has an answer.

## What a fill records

`commerce/src/stocks/solanabuy.ts` quotes through Jupiter, builds the swap for
the signing wallet, and hands the base64 transaction to
`integrations/privy/send-solana-swap.mjs`. That script refuses any transaction
that does not contain the wallet's own public key and the program id of an
allowed router, then signs and broadcasts it with Privy's Solana wallet.

The amount recorded is read back from the chain: `getTransaction`'s token
balances, before and after, for this wallet and this mint. A quote says what
should arrive; only the chain says what did. A signature the cluster has not
confirmed yet is recorded as `outcome_unknown` — not as a fill, and not as a
failure.

## Run it

```bash
# The mock network needs no key and no money: prices come from CoinGecko,
# nothing is signed, and the attempt id says mock.
export STOCKS_ENABLED=true NETWORK=sepolia
export COINGECKO_API_KEY=<demo or pro key>      # pro for the onchain endpoints
node scripts/serve.ts

curl -s localhost:8787/v1/stocks?chain=solana | jq '.solana.stocks[:5]'
curl -s -X POST localhost:8787/v1/stocks/buy \
  -H 'content-type: application/json' \
  -d '{"user_ref":"ada","symbol":"AAPLx","amount":"2.00","chain":"solana"}'
```

A live buy needs `NETWORK=mainnet`, `PRIVY_SOLANA_WALLET_ID`, and a Privy wallet
funded with USDC; without a signer the rail refuses in plain words and the mock
keeps working.

## Configuration

| variable | default | what it does |
| --- | --- | --- |
| `COINGECKO_API_KEY` | none | Pro or demo key. Onchain endpoints (liquidity, decimals) need one. |
| `COINGECKO_STOCK_CATEGORIES` | `xstocks-ecosystem` | Issuer categories to read. |
| `SOLANA_MIN_POOL_USD` | `10000` | Refuse a buy below this much pool depth. Cannot go under 5000. |
| `SOLANA_MAX_IMPACT_PCT` | `1` | Refuse a quote that moves the price more. Cannot exceed 2. |
| `JUPITER_API_KEY` | none | Uses the paid host; keyless works, rate-limited by IP. |
| `SOLANA_RPC_URL` | mainnet-beta | Where confirmations and balances are read. |
| `PRIVY_SOLANA_WALLET_ID` | none | The Privy wallet that signs. Without it mainnet refuses. |
| `SOLANA_SIGNER_SCRIPT` | `integrations/privy/send-solana-swap.mjs` | The fixed signer. |
| `SOLANA_ROUTER_PROGRAMS` | Jupiter v6 | The only programs a signed transaction may call. |

## The agent's wallets

One wallet per rail, owned by the app and never exported:

```sh
PRIVY_APP_ID=… PRIVY_APP_SECRET=… PRIVY_AUTHORIZATION_PRIVATE_KEY=… \
  node integrations/privy/assign-agent-wallets.mjs
```

It finds an existing Base or Solana wallet for the agent, creates one only when
there is none, and writes ids to `local/privy/agent-wallets.json` (or
`BAILEY_AGENT_WALLETS`). A second run changes nothing. Then set on the server:

| variable | rail |
| --- | --- |
| `PRIVY_STOCK_WALLET_ID` | Base — signs the stock swap |
| `PRIVY_SOLANA_WALLET_ID` | Solana — signs the Jupiter swap |

Both wallets are app-owned, so `PRIVY_APP_ID` and `PRIVY_APP_SECRET` are the whole
credential and no authorization key is needed. A wallet owned by a key quorum —
the original Base one was — also needs `PRIVY_AUTHORIZATION_PRIVATE_KEY`, the
P-256 key registered in that quorum, because Privy wants each request signed by a
member. The signer scripts send an authorization only when that key is present and
looks real, so a deployment without one works, and a placeholder cannot break the
rail it does not belong to.

Both wallets start empty. A live buy needs USDC on the right chain plus SOL for
fees on Solana; without it the buy is refused by the swap itself, with the reason
recorded. Nothing else about the deployment changes, and the mock network needs no
funding at all.

## On Render

The blueprint sets the non-secrets already. Two values have to be pasted into the
service's environment, because they are keys:

- `COINGECKO_API_KEY` — the Pro key (the onchain endpoints refuse a demo key's host).
  Without it the catalogue still lists, and a live buy refuses because it cannot
  check the pool.
- `PRIVY_SOLANA_WALLET_ID`, so the Solana rail knows which wallet signs. The app's
  own `PRIVY_APP_ID` and `PRIVY_APP_SECRET` complete the credential: both wallets are
  app-owned, so `PRIVY_AUTHORIZATION_PRIVATE_KEY` is only needed for a wallet owned
  by a key quorum. Give that variable the key as base64 PKCS#8 DER — `openssl
  pkcs8 -topk8 -nocrypt -in key.pem -outform DER | base64` — or as the PEM itself,
  which the signer converts.

`NETWORK=sepolia` is the demo setting: every buy is a mock at the CoinGecko pool
price, and the attempt id says `mock`.

## What this is not

- **Not a share.** An xStock is an issuer's token that tracks a share; the
  issuer's terms, not a brokerage account, decide what redemption means. Bailey
  says so wherever it names one.
- **Not a market maker.** Buys are routed, never filled by us, and a route that
  moves the price is refused.
- **Not advice.** Plans buy on a schedule or a dip rule; nothing suggests what to
  buy.

## Not built yet

- Selling. Plans buy only; nothing is ever sold without being asked.
- Per-issuer preference on a plan (`xstocks` over `ondo` for the same company).
