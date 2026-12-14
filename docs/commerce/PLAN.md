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
| UCP client: profile discovery, catalogue search, checkout pricing | `merchants/ucp` | Live against Supermart.ng: real prices, a real ₦12,200 checkout |
| A store resolver answering UCP, adapter, browser or no | `merchants/resolver.ts`, `GET /v1/stores/resolve` | Live |
| A page quote for a store with no adapter | `merchants/browser/quote.ts`, `GET /v1/stores/quote` | Live: JSON-LD, then OpenGraph, microdata, visible text |
| Buying at a UCP store through the vault | `payments/sapiom.ts`, `merchants/ucp/buy.ts`, `POST /v1/stores/buy` | Built and tested; waits on a saved card |
| Driving a store's own checkout to its payment step | `merchants/browser/checkout.ts`, `browser/address.ts` | Live at Supermart: real checkout, address in, ₦16,699 with shipping, stops at Paystack / Bank transfer |
| Reading a store's transfer instruction | `merchants/browser/checkout.ts` (`choosePayment`) | Live at Supermart: GTB / 0153912558 / ₦16,699, nothing ordered |
| Placing a transfer order for the person to pay | `merchants/browser/checkout.ts` (`completeTransferOrder`) | Built: presses only the store's own "Complete order" control, never one that pays, and reads the order number it confirms |
| A browser purchase, approved then placed | `POST /v1/stores/checkout`, `POST /v1/orders/:id/place-transfer` | Built: order and ceiling first, the store driven only after approval, and a checkout above the ceiling refused with `402 spend_cap` |
| The person's own card, stored once with a passkey | `payments/vaultsession.ts`, `POST /v1/vault/session` | Live: one link per person; Agentcard keeps the card, we keep the user id |
| A card that arrives without polling | `payments/vaultwebhook.ts`, `POST /agentcard/webhooks` | Built: signed deliveries, five-minute window, one row per person |
| A vault page: the card, the vault's cap on it, and Bailey's limits told apart | `frontend/src/pages/vault.tsx`, `payments/vaultpreset.ts`, `GET /vault/data`, `POST /vault` | Built: one signed link; the card limit is an Agentcard preset the person sets, enforced by the vault |
| Sign-up gated, and keys that can be retired | `api/server.ts` (`/v1/signup`, `/v1/keys/revoke`, `/v1/keys/rotate`), `config.ts` (`signupFromEnv`) | Built: closed unless an operator opens it on the mock network, or gates it on a sign-up secret anywhere; a revoked key is refused from the next request and rotation retires the old one |
| Cancelling an order, and over MCP | `POST /v1/orders/:id/cancel`, `cancel_order` | Built: a quoted or waiting order can be cancelled by the person; refused once paid, once the store has placed it, or while a card approval is still open — that link can still pay |
| Asking a store whether it delivers, before buying | `merchants/browser/shipping.ts`, `POST /v1/stores/shipping`, `store_shipping` | Built: the store's own checkout is walked to its shipping step, its methods and total read, and its refusal quoted verbatim; no card, no payment, no order |
| Paying a store's own checkout with the stored card | `payments/vaultcheckout.ts`, `browser/vaultpay.ts`, `POST /v1/orders/:id/pay-vault` | Built: the page's processor request is paused, the person approves the store and the amount with their passkey, and the processor's answer finishes the page. Only the processors the vault names (Stripe, Shopify, Adyen, Square and 18 more) — not Paystack |

Everything above is one job done well: buy tokenized stock, safely, with a human
in the loop. The rest of this plan turns that into a general commerce tool.

## Next, in order

### 1. Runtime independence

The blocker. The shopping rail spawns a local browser, so the API only did
shopping work on the owner's laptop.

- ~~Sessions in Postgres.~~ Done: `SqlSessionStore` keeps the same AES-256-GCM
  envelope in a `browser_sessions` row, so any instance can resume a login and a
  dump of the table is not a set of logins. Keyed per person today, which is
  enough while Jumia is the only merchant and changes when there is a second.
- A hostable browser. `PlaywrightProvider` takes a `remote` browser now: any
  `COMMERCE_BROWSER_CDP_URL`, or a Browserbase session opened per run and
  released when the run ends.
- **Done when** a Jumia search, quote and order run with the owner's machine off,
  against a hosted browser, with the session resumed from the database.

### 2. Buy anything, Nigeria first

Order of work inside this phase: the UCP client first, because a Nigerian grocery
store already answers on it and it is the shortest path to a real purchase; then
the URL path and the browser, which cover every store that does not speak UCP.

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

- **Bank transfers are paid by the person, never by us.** Most Nigerian
  checkout states an account, a bank and an amount; we drive the order to that
  point and press "Complete order" once the person has approved, which creates
  the order and its number without paying anything. The person sends the money
  from their own bank app with that number as the reference, and we poll the
  order afterwards. Moving naira out of a platform balance would make this
  service a money transmitter and drag a KYC obligation into a shopping agent,
  so the payout rails are gone: `PaystackPayout`, `FlutterwavePayout`,
  `payoutFromEnv` and `POST /v1/orders/:id/pay-transfer` were removed on
  2026-12-14. Paystack and Flutterwave remain as **collecting** rails only.
- **Wallet transfers stay ours**, because a wallet send is a signed
  transaction, not a payout from a balance we hold: the person's own limits and
  the passkey ceremony in `stocks/passkeys.ts` gate it, exactly as they gate a
  stock buy.
- **The person's own wallet** as a first-class payment source: USDC through the
  passkey gate that already exists. For someone holding stablecoins this is the
  shortest path — no card, no transfer code.
- **Sapiom for international cards.** Its hosted page is the sign-up: the person
  saves a card with Face ID there, and we hold a user key, never a number. Its
  spending rules are surfaced on our limits page, so a person learns one concept
  rather than two.
- **An address book**, with delivery points and estates, because a checkout that
  collects neither fails at the last step. For a UCP merchant the address never
  goes to the store from us: it travels with the purchase and the vault fills it
  into the checkout, which is why a store that ignores an agent's destination
  still receives one.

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

## Merchants we can reach, and how

`supports(store)` answers with one of four tiers, cheapest and most reliable first:

1. **UCP over MCP** — the merchant publishes the Universal Commerce Protocol.
   Supermart.ng does today: `https://www.supermart.ng/.well-known/ucp` advertises
   `2026-08-25` with checkout and fulfilment, and `https://www.supermart.ng/api/ucp/mcp`
   exposes `search_catalog`, `get_product`, `create_cart`, `create_checkout`,
   `complete_checkout`, `get_order`. No browser, no scraping, and every Shopify
   storefront that switches UCP on joins the same tier.
2. **A typed adapter** — Jumia today, where precision, affiliates and menus are
   worth code.

A UCP store fetches the agent's profile before it accepts a call, so the API
publishes one at `/.well-known/agent.json`: the version it speaks and the
capabilities it consumes, and nothing else.

A UCP store takes payment through a handler it advertises, and for a Shopify
storefront that is Shopify's own card handler, which wants a token Shopify issues;
the alternatives are Google Pay and Shop Pay. So a card we hold cannot be posted
to a UCP checkout. The vault's UCP leg is how one is paid instead: we send the
store's own checkout — currency and line items, no payment data — and the vault
opens it, fills the address and contact, relays the card at the processor, and
answers with the merchant's confirmation as `order.outcome`. Only `confirmed` is
an order.
3. **The browser** — the generic path: read the product page's structured data,
   drive the checkout, let Sapiom fill the card.
4. **Unsupported** — said before the intent is accepted, never after.

### Flights (Duffel)

Amadeus's self-service portal was decommissioned on 17 July; only the enterprise
portal remains, so it is not a path for us. Duffel is: free test mode, 300+
airlines across NDC, GDS and low-cost, and the whole lifecycle — search, book,
change, cancel, seats, bags — with ticketing riding their accreditation.

The open question is Nigerian carrier content: Air Peace, Ibom Air and the
domestic low-cost carriers are not reliably in GDS/NDC feeds, so test a
Lagos-Abuja search before promising domestic flights.

### Food and groceries

- **Chowdeck** has a real API at `api.chowdeck.com/merchant`: menus, orders,
  create, retrieve, **track**, discounts, wallet. It is merchant-side, so consumer
  ordering on someone's behalf may need a partner arrangement; confirm before
  building against it.
- **Glovo** has a partner API that needs an agreement, not just a key.
- **Jumia Food and Bolt Food have both left Nigeria**, so neither is a rail.

## Tracking every purchase

One status machine for every rail, in one place:

`quoted -> approved -> paid -> placed -> dispatched -> delivered`, with
`failed`, `cancelled` and `refunded` as terminal branches, and `unknown` as a
state that stops and asks a person instead of guessing.

Three sources feed it: webhooks where the merchant has them (Chowdeck, UCP
checkouts, Paycrest), polling where they do not (flight status through
AeroDataBox or AviationStack, courier tracking), and our own attempt ledger for
everything we did ourselves. Notifications follow the channel the person used —
the chat for an order the agent started, email for a delivery that lands hours
later.

## Decisions open

- ~~Paystack or Flutterwave first for Nigerian payments.~~ Settled: they collect,
  they never pay out. A merchant's bank-transfer instruction is handed to the
  person to pay from their own bank.
- Whether the AgentCard credentials replace Sapiom or sit alongside it. Sapiom is
  the card layer; AgentCard matters only if opencommerce's API tier opens.
- The Agentcard vault is per person now (`vault_users`, `vault_sessions`), and the
  webhook path is signed and replay-checked. What it still needs is a production
  client: the pair configured today takes a test-mode card, which live merchants
  decline. The endpoint also has to be registered against that client
  (`POST /api/v2/webhook_endpoints`, `vault.*`) and its secret set as
  `AGENTCARD_WEBHOOK_SECRET`.
- `SAPIOM_USER_KEY` reaches a live account: the merchant check answers, and a
  real purchase at Supermart refuses with `no_saved_card`. That one needs no
  code; it needs a card on the vault's setup page.

## Non-goals

- Holding card numbers ourselves. A processor tokenises; we store brand, last
  four and expiry.
- Letting the model see a link or a payload it could act on alone.
- Per-merchant adapters at scale. Coverage comes from feeds and a generic browser
  path; adapters exist only where precision pays for them.
- A second approval ceremony. Cards and our own rails must look like one thing to
  the person.
