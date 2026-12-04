# Agentcard's Purchase API, against our merchant plugin

Read from Agentcard's own docs on 4 December 2026:
[quickstart](https://agentcard.ai/docs), [REST reference](https://agentcard.ai/docs/api),
[MCP server](https://agentcard.ai/docs/mcp). Two products use the name: the
purchase API from Alchemy at `agentcard.ai`, and a separate card-issuing platform
at `agentcard.com`. This compares the first, because it is the one that sells
"one API call and your agent buys anything online".

## What Agentcard's Purchase API is

A per-purchase payment credential. The agent states the merchant, the item and the
amount, and gets back a card that works for that purchase only. Two sources:

- **Issued card (default).** A single-use virtual Visa capped at the requested
  amount, funded by a temporary hold on the user's saved payment method. Ready
  immediately, live for seven days, charged only if a merchant uses it. The API
  returns the PAN, CVV, expiry, cardholder name and billing address in the
  `POST /api/spend-requests` response — the agent fills them into the merchant's
  checkout.
- **Connected card (experimental).** A merchant-scoped network token minted from
  an enrolled Visa or Mastercard (Visa Intelligent Commerce first). The person
  approves each purchase with a passkey in a browser, then
  `POST /api/agentic/instructions/:id/credentials` releases the one-time
  credential exactly once. Multiple cards can be enrolled and chosen per purchase.

The work the API does **not** do: it does not find the item, read the merchant's
page, quote a total, or place an order. `merchant.name`, `merchant.url`, `item`
and `amount` are all supplied by the caller, in USD cents (or decimal USD for a
connected purchase). There is no search, no cart, no merchant adapter, and no
verification that the amount matches anything on the merchant's page.

Spending controls are account-level: a per-card cap of $150 during beta, separate
budgets for issued and connected cards (default $100), a hard $200/day ceiling for
normal direct accounts, KYC before the first spend, and email approval from the
account owner for limit increases. Purchases share a read model
(`GET /api/purchases`) with statuses `pending`, `awaiting_approval`, `ready`,
`completed`, `expired`, `canceled`, `declined`, `failed`; `GET /api/3ds-codes`
returns verification codes from the last five minutes.

Useful properties: the user's real card is never handled by the agent during
enrollment, issued credentials are single-use and capped, and a browser approval
link can approve a purchase but cannot retrieve card numbers.

## What our merchant plugin is

`MerchantAdapter` (`commerce/src/core/merchant.ts`) is one module per store, and
Jumia is the first implementation. Each adapter owns the parts Agentcard leaves to
the caller:

- **`search` and `item`** read the merchant's own catalog and product page, or the
  store's API for the planned WooCommerce, Bumpa and Shopify plugins.
- **`quote`** builds the merchant's cart and reads subtotal, delivery and total from
  the page. The amount is never composed in model context and never supplied by the
  caller.
- **`startOrder`** either hands the person the merchant's own product URL, or drives
  the merchant cart to checkout with the person's own linked session.
- **`getStatus`** reads the merchant's order list and maps its words to our state
  machine. A merchant that shows nothing yields null, not a guess.
- **Approval** is a passkey assertion over the exact quote terms, minted by the
  review site and verified as an HMAC against the stored terms hash. Chat can never
  approve anything.
- **Spending controls** are per-order plus rolling daily, weekly and monthly caps in
  SQLite, denominated in naira.

The merchant plugin never holds a merchant's processor secret. The planned
WooCommerce, Bumpa and Shopify adapters use the store's own checkout and return the
store's `checkoutUrl`; Paystack and Flutterwave rails exist only for a merchant that
explicitly asks us to take the payment.

## Side by side

| | Agentcard Purchase API | Our merchant plugin |
| --- | --- | --- |
| Unit of work | A card credential for a stated total | A merchant order with terms read from the store |
| Who supplies the amount | The agent (`amountCents` / `amount.value`) | The merchant page, by code |
| Catalog, search, quote | None | `search`, `item`, `quote` per merchant |
| Merchant integration | None; checkout is the agent's problem | Adapter per store, allowlisted hosts, page or API reads |
| Currency | USD (integer cents, or decimal USD) | NGN |
| Funding | Hold on the user's saved card, or connected Visa/Mastercard token | Person pays on the merchant's checkout; NGN transfer rails behind an explicit merchant opt-in |
| Approval | Passkey for connected cards; issued cards rely on limits | Passkey over the exact terms on every purchase |
| Spend ceiling | $150 per card, ~$100 per budget, $200/day direct accounts | Per-order, daily, weekly, monthly naira caps held atomically |
| KYC | Required before first spend on direct accounts | None; one API key and salted user hashes |
| Card data in agent context | Yes for issued cards (PAN/CVV/billing returned to the caller) | Never; handoff keeps the person on the merchant page, the optional vault returns placeholders |
| Status source | Agentcard's own purchase records, plus 3DS codes | The merchant's own order page or webhook |
| Failure vocabulary | `amount_over_max`, `over_spend_limit`, `identity_verification_required`, `daily_spend_limit_exceeded`, `hold_failed`, `issue_failed` | `invalid_input`, `approval_changed`, `spend_cap`, `merchant_unsupported`, `store_unavailable`, `outcome_unknown` |
| Surfaces | REST, CLI, MCP, skill endpoint | REST, TypeScript SDK, MCP, Bailey plugin |
| Best at | Paying a checkout that already exists, anywhere cards work | Buying from a specific Nigerian store with a verified total |

## What this changes for us

**They are complements, not alternatives.** Agentcard is the card leg; we are the
merchant leg. An agent that wants to buy a specific Jumia notebook still needs a
search, a page-read quote, delivery terms and an approval bound to those terms.
Agentcard would supply the credential at the last step — after the person approved
our quote — if it supported the market.

**It is a closer fit to `CardVault` than the old Vault product.** Our `vault.ts`
rejects Agentcard because "Agentcard Vault relays only into a fixed processor
list". The Purchase API's issued-card path is not a processor relay: it returns a
one-time Visa credential the browser can fill into any supported checkout, which is
the same shape as Sapiom's placeholder flow. That assumption should be corrected in
the README even though the choice does not change today.

**Three facts still keep it off the Jumia path.** The purchase API is denominated in
USD and its docs describe US card programs; they do not state that Nigerian-issued
cards, or Verve, are accepted. It requires KYC that our no-account model does not
have. And the agent receives the PAN and CVV, which our rule "no card numbers in
model context" forbids for a browser we drive — Sapiom's placeholder keeps the
number out of the agent entirely. If Agentcard later supports NGN cards and a
server-side relay, it is worth a second look behind the existing `CardVault`
interface, not a rewrite of the merchant adapter.

**What we should borrow regardless.** Two small things are better than ours: a
unified read model across different purchase kinds (`GET /api/purchases` with one
status vocabulary and `sourceStatus` preserved), and a single idempotency key that
replays the original instruction and returns `409` on a body change. Our orders
already replay on `idempotency_key`; the unified status view is worth adopting when
a second rail lands.

**What does not change.** Amounts still come from the merchant page, approval still
binds to the terms hash, and the person still approves every purchase. Agentcard's
model would put the amount in the agent's request, which is exactly the composition
this product refuses.
