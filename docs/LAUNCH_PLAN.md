# Bailey launch plan

What was agreed on 22 December 2026, and the work that follows from it.

## Product

Agentic commerce first, not a general assistant: buying (opencommerce stores and
flights), paying with the person's own card in the Vault with passkey approval,
limits they set, repeat grants, and tokenized stocks on Base. General assistant
features (email, calendar, briefings) wait for the app.

Base only. Solana is switched off on the deployment (`COMMERCE_SOLANA_ENABLED`,
default off).

## Pricing

Free for users for now. No subscription, no Pro plan, and no per-order fee on
opencommerce purchases: Agentcard charges the store's cart total to the person's
card and bills the company 1% from a prefunded balance, so there is no seam for a
Bailey fee there.

Revenue comes later, from the places Bailey is in the money path:

- **Stock interface fee** — 0.75% per buy, 0.5% per DCA run, no minimum, waived
  during launch, shown as its own line in the approval and on the limits page.
  Framed as an interface fee (the way wallets charge for swaps), never as a
  commission or a recommendation. US persons are geofenced from the stock rail
  (issuer terms); shopping, flights and stablecoin sends stay open to them.
- **Local merchant commission** (5–8%) when Nigerian rails land.
- **Ramp spread** through Paycrest, later.
- **Affiliate revenue** where a store already pays it.
- **Agentcard Enterprise custom fees / Issuing revenue share** at volume.

Funding: grants (Base ecosystem, Optimism/Superchain, Lisk/Polygon, EFInA and FSD
Africa, Google for Startups Black Founders Fund, Meta hackathons), not loans.

## Scope for this round

No on-ramp and no off-ramp. People fund their own wallets (send USDC on Base to
their Bailey address) and pay with their own card. The Paycrest ramp comes later.

Four doors, one account:

| Door | Who it is for | What it needs |
| --- | --- | --- |
| WhatsApp Cloud API | Nigeria first | number, templates, webhook |
| Remote MCP | US and international users, builders | public endpoint, install docs, connect page |
| iMessage (Photon) | US testers | a line |
| HTTP API / SDK | anyone building their own | keys, docs |

WhatsApp ships on the Business Cloud API with a `wa.me` link and QR code, framed
as a commerce and errands service, never as a general AI assistant (Meta's
Business Solution Terms §4.7). The Agent Platform adapter can exist in the code
but is not a launch channel.

## Identity

The account key is the Clerk user id. `user_ref` hashed with `COMMERCE_USER_SALT`
into `userRefHash` stays the single key for the Vault `external_user_id`, the
opencommerce shopper id, limits, repeat grants and the stocks wallet.

Channel identities (`wa:+234…`, `tg:…`, `imessage:…`) are aliases on that
account, never accounts of their own. Wallets and vault users are minted per
account, never per channel. A phone number is an alias that can be re-bound, not
a credential: sensitive actions ask for the passkey or a one-time code.

## WhatsApp templates

Seven utility templates and one marketing template. URL buttons point at our
short redirect (`/a/{token}`) which 302s to the exact Agentcard link; the body
carries the returned URL byte-for-byte.

- `approval_link` — order awaiting passkey approval (merchant, item, amount,
  deadline)
- `add_card_link` — `needs_card` or no card in the vault
- `order_update` — placed, shipped, delivered, tracking, delivery PIN
- `payment_update` — declined, refunded, total changed above the ceiling, cap hit
- `repeat_grant_link` — the passkey grant link for repeat buys
- `stock_update` — a stock buy filled, or a DCA run or skip
- `transfer_instruction` — approval plus bank instruction for transfers and
  stock sends
- `daily_briefing` — marketing, opt-in, with an opt-out

## Work, in order

1. **Base-only PR.** The `capy/base-only` branch switches Solana off: catalogue,
   wallets, balance, send, buy, DCA plans, swaps and transfers refuse or omit
   Solana; the MCP instructions say only Base is in use. Verify with the test
   suite and `tsc`, open the PR, merge, confirm the commit on `/healthz` and that
   live `/v1/stocks` omits `solana`.
2. **Flights live rehearsal.** Swap `AGENTCARD_CLIENT_ID` and
   `AGENTCARD_CLIENT_SECRET` to production on Render, then run the scripted
   rehearsal: `search` → `quote` with the traveler → `buy` → expect
   `awaiting_approval` with `approval_url` → approve with the passkey →
   `pay_with_vault` → expect the placed order with `merchant_order_ref`. Use the
   cheapest domestic fare. Failure signatures: `sandbox_mode` (credentials not
   swapped), `vault_approval_required` with no link surfaced, `approval_expired`
   (the 15-minute window), `store_unavailable` (now carries the store's reason).
3. **WhatsApp service in `agent/`.** Webhook receiver with `X-Hub-Signature-256`
   verification and dedupe on message id, per-person queue, Postgres sessions,
   identity (Clerk user minted from `wa_id`, link table), tool calls into the
   commerce MCP, outbound sender (text, media, template), typing indicator,
   24-hour window tracking with template fallback.
4. **Link policy from the first commit.** Approval and add-card URLs leave as
   their own messages straight from the API response; the model sees
   `link_sent: true` only; it never approves, never retypes a link, never invents
   an amount.
5. **Submit the WhatsApp templates** with sample values.
6. **MCP public door.** Public endpoint, landing page with a 60-second install
   per client (Claude, ChatGPT, Cursor), connect page (sign in → vault link →
   card → limits), per-account daily caps and an audit log.
7. **Stock interface fee.** Confirm which Base router or aggregator the stock
   path uses and whether it accepts an integrator fee, add a treasury address,
   surface the fee as a line in the approval and on the limits page.
8. **Operations.** Cost ledger per order (Agentcard fee, tokens, messages),
   tester allowlist, health check after every deploy.

## Open items

- Whether Render overrides the cap defaults via `COMMERCE_CAP_DAILY`,
  `COMMERCE_CAP_WEEKLY` or `COMMERCE_CAP_MONTHLY` (affects the ₦1M per-order
  claim).
- Which Base venue the stock path swaps through, and therefore how the 0.75% is
  collected.
- Issue #156 (opencommerce quote returning a previous basket) is still open;
  believed fixed by #157, verify and close.
- PRs #70 and #28 are old and outside launch scope.
- iMessage needs a Photon line; about 50 new contacts per line per day.
