# Commerce: a buy tool for AI agents in Nigeria

An agent searches an allowlisted Nigerian store, gets an exact quote, starts a
purchase, and tracks the order. A person approves every purchase on a passkey
review page. We never hold money: the buyer pays the merchant on the merchant's own
checkout, or from the buyer's own wallet inside limits they set.

## Assumptions

Recorded where the brief left room. Each is a decision, not a finding.

- **TypeScript for the platform, Python for Bailey.** The brief asked for a
  TypeScript SDK; Bailey is Python and stays that way. The two meet over HTTP, which
  is also how an outside developer uses this.
- **Playwright only, no Browserbase.** The owner asked for Playwright instead. One
  `BrowserProvider` sits behind a small interface so a hosted provider can be added
  without touching a merchant adapter.
- **A fresh browser context per run is the isolation unit.** A true per-run container
  needs a container runtime this host does not have. Process-level isolation is
  narrower than the brief, and this is the one place the plan is thinner than asked.
- **Sapiom for the card vault, behind a flag, off by default.** Agentcard's newer
  Purchase API issues a one-time Visa credential for a checkout, but it is USD
  denominated, needs KYC and hands the PAN/CVV to the caller; no Nigerian-issued
  card or Verve support is stated. Sapiom's browser checkout keeps the number out
  of the agent and is processor-agnostic. Neither provider lists Verve, so Verve
  stays excluded. The full comparison is in
  [Agentcard's Purchase API, against our merchant plugin](../docs/commerce/AGENTCARD_COMPARISON.md).
- **Handoff first on Jumia.** Jumia forbids automated collection in its terms, so
  browser mode exists but is gated behind written clearance and is exercised only
  against our own fixture store.
- **No accounts, so no address book.** `/v1/quote` takes coordinates or the address
  itself on every call, and refuses `address_id`. Customer references are stored only
  as salted hashes.
- **One approval site per rail.** Chat text never approves anything; the review site
  mints a signed assertion the API verifies against the exact terms.

## Quickstart

```ts
import { buyTool } from './src/sdk/index.ts';

const tool = buyTool({
  baseUrl: 'https://commerce.example.test',
  apiKey: process.env.COMMERCE_API_KEY!,
  sendLink: (link) => chat.send(link.url),          // the person opens it and approves
});

const { items } = await tool.search('notebook', { limit: 3 });
const order = await tool.buy({
  itemId: items[0].id,
  delivery: { type: 'coordinates', latitude: 6.5244, longitude: 3.3792 },
  userRef: 'user-42',
  maxSpend: { amount: '7000.00', currency: 'NGN' },
  idempotencyKey: 'buy-1',
});
console.log(order.approval_url, order.status);      // awaiting_user, never paid by us
```

## What is here

| Path | Role |
| --- | --- |
| `src/core/money.ts` | Exact integer minor units; decimal text only at the edge |
| `src/core/order.ts` | Order state machine; only a rail can confirm payment, only a merchant can place |
| `src/core/limits.ts`, `store.ts` | Per-order and rolling daily/weekly/monthly caps, held atomically in SQLite |
| `src/core/events.ts` | Usage events with a salted consumer hash and a closed field set |
| `src/core/merchant.ts` | `MerchantAdapter`, `SearchCache`, the host allowlist |
| `src/merchants/jumia/` | Jumia: search, item, quote (handoff then browser), start order |
| `src/merchants/jumia/affiliate.ts` | JForce commission links: wraps the product page a person is shown |
| `src/browser/session.ts` | `BrowserProvider`, per-run context, AES-256-GCM session vault, audit log, redaction |
| `src/payments/rails.ts` | Transfer rails: Paystack and Flutterwave through their APIs, merchant pages through the DOM |
| `src/payments/vault.ts` | Sapiom card vault behind the flag; placeholder cards only |
| `src/payments/cardcheckout.ts` | `payByCard`: merchant check, prepare, placeholder, inject, submit, status |
| `src/browser/card.ts` | Types a placeholder into the merchant's own fields; returns no value |
| `src/core/carddata.ts` | The edge's refusal: card data never arrives over HTTP |
| `src/api/` | `/v1` HTTP API, signed `order.updated` webhooks |
| `src/jobs/reconcile.ts` | One look at a merchant, stepped through the state machine, for the route and the worker alike |
| `src/jobs/worker.ts` | The per-merchant worker: settles transfers, advances paid orders, drains webhooks, runs the daily smoke |
| `src/jobs/smoke.ts` | The must-pass checkout smoke: flows 1–5 driven to just before any charge |
| `src/config.ts` | One boot from the environment, for the API and the worker alike |
| `src/api/console.ts` | The console: a signed cookie, no key stored, every value escaped |
| `scripts/serve.ts`, `scripts/worker.ts` | The two processes |
| `scripts/checkouts-smoke.ts` | Runs the five must-pass checkouts up to just before any charge and exits 1 on a failure |
| `src/sdk/`, `src/mcp/` | `buyTool` and the MCP server (`search`, `quote`, `buy`, `status`) |
| `scripts/jumia-smoke.ts` | Step 1 diagnostic: what Jumia actually does with a headless run |
| `scripts/jumia-login.ts` | The person's half of the login handoff: visible sign-in, then a private storage state |
| `scripts/rails-verify.ts` | Live check of both transfer rails against the processors' sandboxes |
| `scripts/jforce-link.ts` | Prints the JForce link for one product page, for one click that proves attribution |
| `test/` | `node --test` suite, hermetic, against a local fixture store |

## What the smoke run found

`node scripts/jumia-smoke.ts` writes `local/jumia-smoke/result.json` and one
screenshot per stage. On 4 December 2026, headless Playwright reached Jumia's
checkout with no bot challenge: home → catalog → product → add to cart → cart →
checkout, landing on `/customer/account/login/?return=…/checkout/summary/`. The
verdict is `login_required`, not `blocked`: an anonymous run is gated by the
merchant's login, and the login form itself carries Cloudflare Turnstile.

That is why handoff is the first mode and why browser mode needs the person's own
session. Saved sessions are encrypted with AES-256-GCM under a key that is never in
the database, expire on their own, and can be deleted per user.

A catalog page that serves cards but yields none is now a distinct failure: the
adapter records a `search_empty` audit line and a screenshot, and answers
`merchant_unsupported` with the observed URL, card count and first anchors. A page
with no cards stays `not_found`, and a bot challenge is `merchant_blocked` with the
marker that matched, so an egress block cannot read as "no matching products". That
distinction is what made the 4 December selector change look like an empty search.
On the live page that morning, the adapter's browser saw 40 `article.prd` cards, 40
`a.core`, 40 `.name` and 40 `.prc`, but every card's first `a[href]` was the
wishlist/login link (`/customer/account/login/?tkWl=…`) rather than the product
link ending in the SKU. The adapter now selects the anchor by href shape, wherever
it sits in the card.

## Linking a person's Jumia login

Browser mode needs a session we are not allowed to create. The handoff has two
halves and neither one handles a password:

1. `GET /v1/sessions/jumia` (or the Bailey plugin's `login` action) returns Jumia's
   own login URL and instructions. The person signs in there, including Turnstile
   and any OTP, in a browser on their own machine.
2. That browser's Playwright storage state is linked with
   `POST /v1/sessions/jumia` (`{ storage_state, ttl_seconds? }`). The state is
   shape-checked, encrypted with AES-256-GCM and expires; `DELETE /v1/sessions/jumia`
   forgets it.

`node scripts/jumia-login.ts --upload` does both on the machine the person is
sitting at: it opens a visible Chromium at the login page, waits until the page
leaves the login path, writes the state to `local/jumia-state.json` with mode 0600,
and posts it when `BAILEY_COMMERCE_API_URL` and `BAILEY_COMMERCE_API_KEY` are set.
The adapter resumes the session on the next browser quote or order, and
`startOrder` names the same login URL in its `approval_required` details when the
session has expired. The SDK mirrors this as `login()`, `linkSession()` and
`unlinkSession()`.

## What the rails found

`node scripts/rails-verify.ts` writes `local/rails-verify/result.json`. On 4
December 2026, against test-mode keys, it changed two things.

**The hosted checkout pages cannot be read, so we stopped trying.** Paystack's
`checkout.paystack.com` answers a headless browser with Cloudflare's "Just a
moment…" bot check and no transfer details; Flutterwave's page loads but renders
no account details into the DOM at all. Reading them would mean defeating bot
protection, which this tool does not do. Both rails now ask the processor's API
instead, and `--page` keeps the page attempt reproducible as the evidence.

**The APIs state the transfer outright, and each in its own shape.** Paystack's
`POST /charge` requires `account_expires_at` *inside* the `bank_transfer` object —
beside it, the sandbox refuses with `missing_params` — and answers with `bank` as
an object (`{slug, name, id}`), an `amount` in kobo, `account_name`,
`account_number` and an ISO expiry. Flutterwave's `POST /v3/charges?type=bank_transfer`
answers under `meta.authorization` with `transfer_account` (the number),
`transfer_bank`, `transfer_note`, `transfer_amount` as decimal text and
`account_expiration` in Lagos wall-clock time. Both rails compare the amount the
processor adopted against the quoted amount in integer units before handing anyone
an account to pay, and refuse if they differ.

A real ₦5,000 charge on each came back correct-shaped: Paystack returned `Test
Bank`, an account name and number, `500000` kobo and a 30-minute expiry; both
watches read `pending` and never `paid`, which is what an unpaid instruction must
read. Two limits worth stating plainly. Flutterwave's test mode answers with mock
details (`Mock Bank`, `MockFLWRef…`), so the field names are real but the values
are stubs, and its live shape stays unconfirmed until a real payment. And a settled
transaction cannot be produced honestly without paying, so the `paid` paths are
covered by tests against the captured shape, not by a live run.

## The card, and who holds it

Nobody on this side holds a card number. The person's card sits with Sapiom; a run
asks the vault for a **placeholder** — a stand-in number, expiry and CVC, good for one
transaction and one total — types that into the merchant's own checkout fields, and
the processor swaps it for the real credential as the payment goes through. The card
page is the merchant's; the card material is Sapiom's; what crosses between them is a
string that is worthless anywhere else.

That is also why the vault is not an HTTP route. It needs the page the person is
actually on, and injection happens in that page's own fields, so it runs inside a
browser run — `payByCard(run, vault, order, domain)`, never a `POST`.

| Step | Who holds the value |
| --- | --- |
| The card number, expiry, CVC | Sapiom. Never this process, never a log, never a model's context |
| `COMMERCE_CARD_VAULT=sapiom`, `SAPIOM_USER_KEY` | The operator, in the environment. Off unless both are set |
| The placeholder | This process, for one transaction, in memory only, passed straight to the page |
| The merchant's session cookie | This process, encrypted under `COMMERCE_SESSION_KEY` |
| Seed keys | This process, encrypted under `INTEGRATION_ENCRYPTION_KEY`, in `merchant_credentials` |

Three refusals go with it. `assertNoCardData` walks every request body at the edge and
answers 400 `invalid_input` naming the field it found — `card`, `card.number` — so a
route cannot start accepting a PAN because someone pasted one. The vault refuses a
merchant it cannot pay by card, or an amount over the approved ceiling, before anything
is prepared. And `injectCard` refuses a checkout that requires the cardholder name when
the vault did not issue one, before a single field is typed: the name on the card is the
person's, so it is filled when the vault states it and never invented, and a card number
left in a form we then abandon is worse than a form we never touched.

The default is `DisabledVault`, which fails closed: with no vault configured,
`payByCard` throws `rail_unavailable` and the order stays on its transfer rail. The
Sapiom path has never been called against the live API; it is exercised against a
recorded fixture, and the placeholder flow is the part that is actually proven.

## What moves an order

An order used to stand still until a human called `/observe`. Two pieces close that.

**The instruction.** `POST /v1/orders/:id/transfer` asks the order's rail for a
bank-transfer instruction and keeps it on the order: bank, account name, account
number, exact amount, reference, expiry. It refuses an unapproved order, refuses
a rail the merchant's adapter does not declare, refuses to invent a
`bank_transfer` instruction (those are read off a merchant's own page during a
browser run, never created by us), hands back the same instruction on a repeat
call, and refuses an expired one instead of charging a stale amount.

A merchant now declares the rails it can be paid through — Jumia declares only
`bank_transfer`, because Jumia takes the payment on its own checkout. Item ids no
longer hardcode Jumia's prefix either; the prefix names the adapter, so a second
merchant needs no change in the API.

**The worker.** Each tick, in order: ask the processor what became of the
transfer a person was given, ask the merchant what it sees for orders already
paid, then send the webhooks that are due. One order that throws is counted and
retried next tick, never left half-moved. A `pending` or unrecognised status
moves nothing: only the processor's own verdict advances a payment, and only the
merchant's own words confirm placement. The merchant look goes through the same
function the observe route uses, so a worker run and a caller's poll cannot
disagree.

The worker is a module, not a process: `new Worker({...}).start()` returns a stop
function. `scripts/worker.ts` wires it to `src/config.ts` and runs the daily
checkout smoke beside the tick when the operator opts in with `COMMERCE_SMOKE=on`:
flows 1–5 (Crossmint card, Viva card on Nomba, Genesis handoff, Konga cart
handoff, Viva bank transfer) up to the approval step, once a day
(`COMMERCE_SMOKE_INTERVAL_HOURS`, report posted to `COMMERCE_SMOKE_NOTIFY_URL`
when set). The last run is kept in the store's `meta` table so a restart does
not run it again before it is due. `npm run smoke:checkouts` runs the same smoke
by hand and exits 1 on a failure. The account flows use only the dedicated test
account named by `COMMERCE_SMOKE_USER_REF`; without it they are skipped rather
than run against whoever saved a card most recently. A flow that cannot run on
the deployment — a missing vault key, a signed-out Konga session — is reported
as skipped with the reason; the smoke never mints a card consent, submits a card
charge or pays a merchant.

## JForce commission

The affiliate link the operator supplied (`jmia.io/jdOjE1p`) resolves to
`aal4.adj.st` and then to the product page with `utm_source=JFORCE`,
`utm_medium=JF_Affiliate` and an `adj_label`. That means the work is not a
feed-to-link generator: the tracker token, campaign and label live in the link,
the destination is `adjust_redirect`, and the SKU is already in the product URL
we read. `affiliate.ts` substitutes the page and keeps the rest, and `scripts/jforce-link.ts`
prints one such link so it can be clicked.

Only the link a person is shown goes through the tracker. The adapter still
opens the product URL itself, so reading a price never takes the redirect hop,
and a card that is not a Jumia product page — a fixture store, a redirect —
stays plain rather than being wrapped in something we cannot vouch for.

What this cannot promise: that JForce counts the click and pays it. The wrapper
reproduces the link's own parameters, and a substituted target redirects
correctly, but attribution is JForce's side of the ledger. Click one generated
link and check it lands in the dashboard before trusting the numbers.

## Running it

```sh
cd commerce
npm test          # node --test, 139 tests
npm run typecheck # tsc --noEmit

export COMMERCE_DB=/absolute/path/commerce.db
export COMMERCE_USER_SALT=$(openssl rand -base64 32)
export COMMERCE_APPROVAL_SECRET=$(openssl rand -base64 48)
# One public base URL for every link a person opens (order approvals, passkey
# setup, the card page) and for the passkey's own rpID and expected origin.
export PUBLIC_BASE_URL=https://bailey.riftlabs.xyz
# Fallback when PUBLIC_BASE_URL is not set.
export COMMERCE_REVIEW_BASE_URL=https://review.example.test/approve
export COMMERCE_SESSION_KEY=$(openssl rand -base64 32)
export COMMERCE_WEBHOOK_SECRET=$(openssl rand -base64 32)

npm run serve     # the API, and the console at /console
npm run worker    # the process that moves orders

node scripts/jumia-smoke.ts --out ./local/jumia-smoke
npm run smoke:checkouts                  # the five must-pass checkouts, up to before any charge
node scripts/rails-verify.ts             # both rails against the sandboxes
node scripts/rails-verify.ts --page      # plus why the hosted pages cannot be read
node scripts/jforce-link.ts <product-url> --from <resolved jforce link>   # one link to click
```

Both processes boot from `src/config.ts`, so they cannot disagree about the
database, the salt, the caps or which merchants exist. A missing salt, a short
approval secret, a non-https review URL or caps out of order stops the boot in
front of the operator rather than at the first order.

## Moving the database (Render → Neon)

`COMMERCE_DATABASE_URL` is the only database setting. To move the commerce state
to a Neon Postgres, create the database there and copy the rows with the script:

```sh
cd commerce
node scripts/migrate-db.ts --from "postgres://…render external url…" --to "postgres://…neon url…?sslmode=require" --dry-run
node scripts/migrate-db.ts --from "…" --to "…"
```

The target schema is created by the app's own `Store` init, rows are copied in
foreign-key order in one transaction, sequences are reset, and every table's row
count is compared at the end. The target must be empty unless `--replace` is
passed. Then set `COMMERCE_DATABASE_URL` on Render to the Neon URL and redeploy.

The console takes over where the API key does not belong: sign in with the key,
and the browser keeps a short-lived signed cookie naming the developer — never
the key. It shows spend against caps, the funnel, orders by status, recent orders
and the event log, and it sets the webhook URL and test mode. There is no script
on the page at all, and every value from the database is escaped, because a
merchant's product title is untrusted text.

The suite needs no network: the merchant is a local fixture store that speaks the
same markup the adapter reads, so search, cart, quote, approval and webhook paths
are exercised for real. The smoke script is the only thing that touches Jumia.

## The rules, and where they live

- **Non-custodial.** No route holds or forwards money; a processor rail asks the
  processor for an instruction and asks it again for the verdict, a page rail reads
  a merchant's own page and watches it. Payouts from a user's wallet live on the
  Bailey branch.
- **No accounts, no KYC.** One API key; customer references are salted hashes.
- **Human approval.** `POST /v1/orders/:id/approval` needs an HMAC assertion the
  review site mints after WebAuthn; a forged or replayed one gets 401/409.
- **No card numbers.** The vault returns a placeholder, and the placeholder is
  whitelisted field by field. Screenshots mask password, card, CVV, PIN and OTP
  fields by default.
- **Page-read money.** Every amount, title, delivery line and total comes from the
  merchant page in `extract.ts`. There is no price arithmetic in model context.
- **Untrusted pages.** Merchant text is data. Navigation is refused off the
  allowlist before the request leaves the browser (`isAllowlisted`, exact host or a
  subdomain, https only).
- **No bot-protection evasion.** No stealth flags, no proxies, no captcha solving.
- **One event per step** with `developer_id`, `source`, salted `end_user_hash`,
  `type`, `merchant`, `order_id`, `amount`, `status`, `timestamp`; the MCP server and
  SDK set `source` themselves, other callers send `X-Client`.

## What the operator still has to do

- Jumia: an affiliate account and **written clearance** before browser checkout is
  enabled for a real merchant. Until then browser mode is exercised only against the
  fixture store.
- Sapiom: a platform key and sandbox user key, and confirmation that Nigerian-issued
  cards are accepted (not assumed). Then one run against the live vault, because the
  shipped path has only ever seen the fixture.
- Paystack/Flutterwave: webhook signing secrets, and one real settled transaction on
  each to confirm the live shapes — test mode returns mock details on Flutterwave
  and a settled charge cannot be produced without paying.
- JForce: `JUMIA_AFFILIATE_LINK` (paste the link a short code resolves to) or
  `JUMIA_AFFILIATE_TRACKER` with `JUMIA_AFFILIATE_CAMPAIGN`, then one generated
  link clicked through and confirmed in the JForce dashboard.
- Runtime: `COMMERCE_DB`, `COMMERCE_USER_SALT`, `COMMERCE_APPROVAL_SECRET`,
  `PUBLIC_BASE_URL` (or `COMMERCE_REVIEW_BASE_URL`), `COMMERCE_SESSION_KEY` and
  `COMMERCE_WEBHOOK_SECRET`, then `npm run serve` and `npm run worker` under a
  supervisor. Without a webhook secret, deliveries stop rather than post unsigned.
- Legal and compliance: Nigerian counsel on the activity, PCI scope for the vault,
  and the data map for the salted hashes and audit logs.
- Nothing here has moved real money. The Jumia quote, the transfer details and the
  vault placeholder are all rehearsed against fixtures or public pages.
