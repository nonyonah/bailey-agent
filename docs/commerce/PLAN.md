# Commerce plan

Give Bailey a link or a store name and what you want, and it finds it and buys
it — bounded by numbers the person set, approved by the person's own passkey,
and recorded whether it worked or not.

This file is the plan of record. It starts from what already ships, so the
distance to the goal is visible rather than implied.

## Three invariants

These decide every design question below. If a proposal breaks one of them, the
proposal is wrong.

1. **Nothing that can spend is visible to the model.** No card number, no key,
   no signable payload. A link a person opens, and nothing else.
2. **Every purchase is bounded by numbers the person set**, on one page, and a
   refusal names the ceiling it hit.
3. **Every attempt is recorded**, including the uncertain ones, and an uncertain
   outcome stops for a person rather than guessing.

## What already ships

| Capability | Where | State |
| --- | --- | --- |
| Tokenized stock buys on Base (Coinbase catalogue, 497 names) | `commerce/src/stocks` | Live, mock fills on the testnet deployment |
| Tokenized stock buys on Solana (CoinGecko xStocks, pool and impact gate) | `commerce/src/stocks/solana*` | Live, mock fills |
| A wallet per person on both chains | `stocks/walletstore.ts`, `signer.ts` | Live, signer scripts hold the keys |
| Signer ceilings, separate from person limits | `integrations/privy/*` | Live: 25 USDC / 0.05 ETH / 0.05 SOL |
| Person-set limits, enforced server-side | `stocks/personlimits.ts`, `frontend/src/pages/limits.tsx` | Live: `402 spend_cap` names the ceiling |
| Passkey gate on live transfers | `stocks/passkeys.ts`, `frontend/src/pages/approve.tsx` | Live: signed link, single use, five minutes |
| DCA plans and a scheduler | `stocks/plans.ts`, `scripts/worker.ts` | Live |
| Portfolio, activity and an attempt for every fill | `stocks/ledger*` | Live |
| 15 MCP tools over the same client | `mcp/server.ts`, `mcp/tools.ts` | Live |
| Web app: landing, limits, approve | `frontend/` (Coss UI) | Live at `bailey.riftlabs.xyz` |
| Jumia search, quote, order, card link, console | `commerce/adapters/jumia*` | Works, but only while the operator's machine is on |

Everything above is one job done well: buy tokenized stock, safely, with a human
in the loop. The rest of this plan turns that into a general commerce tool.

## Next, in order

### 1. Runtime independence

The blocker. The shopping rail spawns a local browser and keeps sessions on
local disk, so the API only works on the owner's laptop.

- A `BrowserProvider` interface; the local Playwright implementation becomes the
  development one, and a remote implementation connects over CDP to a hosted
  browser. Start on Browserbase, which Sapiom Browser Pay supports.
- Sessions move into Postgres, encrypted, per person and per merchant domain,
  injected into whichever browser we connect to.
- **Done when** a Jumia search, quote and order run with the owner's machine off.

### 2. Buy anything, Nigeria first

- **URL in, price out.** Fetch a product page, read its structured data
  (schema.org `Product`, OpenGraph), return price, stock and a delivery
  estimate. Works on a store we never integrated, and needs no feeds.
- **Resolver with `supports(store)`** — typed adapter, feed-backed store,
  URL-only, or honestly unsupported, answered before we accept an intent.
- **The purchase loop** — search, pick, cart, checkout, hand the live session to
  Sapiom Browser Pay, confirm, receipt. One idempotency key per attempt; never a
  new transaction to escape an uncertain outcome; hand off to a person when the
  outcome is unknown.
- **Feeds, growing behind it** — Jumia through JForce, then Konga, then Nigerian
  Shopify storefronts (`/products.json`), normalised into one index. Product data
  is cached, prices are refreshed on a schedule, and every click goes through the
  tracked link.

### 3. Payments, Nigeria first

Card acceptance is thin in Nigeria and most checkout is bank transfer, USSD or
wallet, so the ordering differs from a US-first build.

- **Paystack or Flutterwave** for card, transfer and USSD.
- **The person's own wallet** as a first-class payment source: USDC through the
  passkey gate that already exists. For someone holding stablecoins this is the
  shortest path — no card, no transfer code.
- **Sapiom for international cards.** Its hosted page is the sign-up: the person
  saves a card with Face ID there, and we hold a user key, never a number. Its
  spending rules are surfaced on our limits page, so a person learns one concept
  rather than two.
- **An address book**, with delivery points and estates, because a checkout that
  collects neither fails at the last step.

### 4. The SDK as the product

- A typed client, one file per domain: `buy`, `stock`, `wallet`, `offramp`,
  `limits`, `activity`. The MCP server becomes schemas plus client calls.
- One entry point — `client.buy({ url, store, intent })` — plus a reference
  integration written the way a stranger would write it.
- Third-party access is granted by a person through the limits page and their
  passkey. A platform key hands out nothing.

### 5. Offramp (Paycrest)

A two-phase order: create, hand back the `receiveAddress`, settle on the webhook
or by polling, with refunds to the person's own wallet. It moves earlier than a
US-first plan would put it, because with wallet payments in the primary path it
is no longer optional.

### 6. The United States

Sapiom for cards there too, and opencommerce for catalogue if their API tier
opens. Both plug into the interfaces above; neither covers a Nigerian merchant,
which is why they come after Nigeria rather than before it.

### 7. x402

Meter our own tools for other agents, per call, settled in USDC. Tracked on
NON-1.

### 8. Bills (VTpass)

Airtime and data: the same verb, a bill instead of a cart. Blocked on which
service IDs the account has, and on generating `request_id` in Africa/Lagos time.

## Decisions open

- Paystack or Flutterwave first for Nigerian payments; both keys are configured.
- Whether the AgentCard credentials replace Sapiom or sit alongside it. Sapiom is
  the card layer; AgentCard matters only if opencommerce's API tier opens.
- Whether `SAPIOM_USER_KEY` is a sandbox key on a real account.

## Non-goals

- Holding card numbers ourselves. A processor tokenises; we store brand, last
  four and expiry.
- Letting the model see a link or a payload it could act on alone.
- Per-merchant adapters at scale. Coverage comes from feeds and a generic browser
  path; adapters exist only where precision pays for them.
- A second approval ceremony. Cards and our own rails must look like one thing to
  the person.
