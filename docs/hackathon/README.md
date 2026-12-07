# Bailey — market data in your chat, and a wallet that adds up

Bailey is a private assistant that lives in iMessage. This submission is the market-data
half of it: ask a price in naira, watch a token, value a Solana wallet, and get told when
something moves — without opening a dashboard.

It ships as an **MCP server** as well as a chat tool, so any agent can call the same
functions: `python -m mcp.server` speaks JSON-RPC over stdio.

Data by CoinGecko API.

## What it does

| Ask | Answer |
|---|---|
| "What's SOL in naira?" | `SOLANA ₦83,124 (-0.48% 24h) · $61.33` |
| "Top movers" | BTC/ETH/USDT with 24h moves, in naira |
| "Is SOL up this week?" | 7-day change, high and low, direction |
| "What are people searching?" | trending coins with 24h moves |
| "Value this wallet" | every SPL token and SOL, priced, totalled in ₦ and $ |
| "Tell me when SOL passes ₦100,000" | a stored alert, checked every five minutes, delivered to the chat |

## How the CoinGecko API is used

| Call | Endpoint |
|---|---|
| `price` | `/simple/price` with `vs_currencies=ngn,usd` and 24h change |
| `search` | `/search` |
| `markets` | `/coins/markets` (naira, ordered by market cap, category filter) |
| `coin` | `/coins/{id}` |
| `chart` | `/coins/{id}/market_chart`, summarised into change/high/low |
| `trending` | `/search/trending` |
| `portfolio` | `/simple/token_price/solana` — one batched call for every mint in the wallet |

Everything goes through the **Pro root** (`pro-api.coingecko.com`) because the key is a
`CG-` Pro key; the key is read from the environment and never leaves the process. Replies
are cached for 45 seconds so a conversational back-and-forth cannot burn credits, and the
attribution line is attached to every payload the tool returns.

Failure is explicit: a missing key, a 404 for an unknown coin, or a 429 rate limit is
reported as its own error. The tool never substitutes an estimate for a missing price —
a test asserts that an empty price stays `null`.

## How Solana is used

The wallet valuation reads Solana directly, not from a price feed:

1. `getBalance` for native SOL, `getTokenAccountsByOwner` (jsonParsed, Token Program) for
   every SPL token account.
2. Mints with a zero balance are dropped; the rest are priced in **one** CoinGecko call.
3. Totals come back in naira and dollars, with a count of tokens CoinGecko had no price for.

This is the "connect to Solana and use CoinGecko data meaningfully" leg of the track without
asking a user to sign anything to get a number.

## Run it

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt      # nothing but the standard library is required
cp .env.example .env                 # add your CoinGecko key
python -m mcp.server                 # the MCP server, JSON-RPC over stdio
```

Try it without a client:

```bash
printf '%s\n' \
 '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
 '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
 '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bailey_crypto","arguments":{"action":"price","coins":["solana"]}}}' \
 | python3 -m mcp.server
```

### Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "bailey-market-data": {
      "command": "python3",
      "args": ["-m", "mcp.server"],
      "cwd": "/path/to/bailey-agent",
      "env": { "COINGECKO_API_KEY": "CG-your-key" }
    }
  }
}
```

### Alerts

`scripts/check_alerts.py` reads the stored alerts, prices them in one call, and messages
the owner when a threshold is crossed. It is driven by a five-minute systemd timer in the
deployed assistant; `--dry-run` prints what it would send.

## What was built from 1 December

New in this hackathon window: the CoinGecko client and cache, the six market-data actions,
the Solana wallet valuation, the alert store with its timer, the MCP server, and the persona
rules that make Bailey quote naira first and never invent a number.

## Tests

```bash
python3 -m unittest discover -s tests -q
```

189 tests. The market-data ones cover naira formatting, direction computed from real chart
points, ambiguous tickers, missing prices, batching the wallet into one call, and alert
firing in both directions.

## Attribution

Every tool result carries `Data by CoinGecko API`, and chat replies name CoinGecko.
