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
- **Sapiom for the card vault, behind a flag, off by default.** Agentcard Vault
  relays only into Stripe, Shopify, Square, Recurly, Razorpay, Adyen and Tranzila;
  none of those is Jumia, Paystack or Flutterwave. Sapiom's browser checkout is
  processor-agnostic. Neither provider lists Verve, so Verve stays excluded.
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
| `src/browser/session.ts` | `BrowserProvider`, per-run context, AES-256-GCM session vault, audit log, redaction |
| `src/payments/rails.ts` | Transfer rails for Paystack and Flutterwave checkout pages |
| `src/payments/vault.ts` | Sapiom card vault behind the flag; placeholder cards only |
| `src/api/` | `/v1` HTTP API, signed `order.updated` webhooks |
| `src/sdk/`, `src/mcp/` | `buyTool` and the MCP server (`search`, `quote`, `buy`, `status`) |
| `scripts/jumia-smoke.ts` | Step 1 diagnostic: what Jumia actually does with a headless run |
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

## Running it

```sh
cd commerce
npm test          # node --test, 77 tests
npm run typecheck # tsc --noEmit
node scripts/jumia-smoke.ts --out ./local/jumia-smoke
```

The suite needs no network: the merchant is a local fixture store that speaks the
same markup the adapter reads, so search, cart, quote, approval and webhook paths
are exercised for real. The smoke script is the only thing that touches Jumia.

## The rules, and where they live

- **Non-custodial.** No route holds or forwards money; `PaymentRail` only reads a
  page and watches it. Payouts from a user's wallet live on the Bailey branch.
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
  cards are accepted (not assumed).
- Paystack/Flutterwave: a sandbox store to exercise the transfer-page reader against
  the processor's real markup, and webhook signing secrets.
- Legal and compliance: Nigerian counsel on the activity, PCI scope for the vault,
  and the data map for the salted hashes and audit logs.
- Nothing here has moved real money. The Jumia quote, the transfer details and the
  vault placeholder are all rehearsed against fixtures or public pages.
