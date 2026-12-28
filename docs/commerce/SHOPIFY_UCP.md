# Shopify UCP: how it fits with Channel3 discovery and Crossmint checkout

Read from Shopify's docs on 28 December 2026:
[Build directly with UCP](https://shopify.dev/docs/agents/ucp),
[Checkout MCP](https://shopify.dev/docs/agents/carts-and-checkout/checkout-mcp),
[Cart MCP](https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp),
[Catalogs](https://shopify.dev/docs/agents/catalog),
[Agent profiles](https://shopify.dev/docs/agents/profiles),
[Auth and rate limiting](https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting).

## The three pieces and what each one is for

| Piece | Role | What it answers |
| --- | --- | --- |
| **Channel3** | Discovery | What can be bought, from which store, at what price — across retailers, not only Shopify. |
| **Shopify UCP** | Direct checkout rail for Shopify stores | The store's own cart, checkout, totals, order state over JSON-RPC MCP — no browser, no page scraping. |
| **Crossmint Agent Checkouts** | Universal checkout rail | Any store URL, including non-Shopify and stores that do not speak UCP: Crossmint runs the store's own checkout and pays with the card in the Crossmint vault. |

The rule stays what it is today: **Channel3 finds the product, and the item is a
`crossmint:<url>` link**. What changes is which rail quotes and buys that link:
a Shopify store that publishes UCP can be quoted and checked out directly over
the protocol; everything else goes through Crossmint as it does now.

## What exists in the repo today

- `commerce/src/merchants/channel3/` — `POST https://api.trychannel3.com/v1/search`
  with `{ query, limit, config?: { country, currency } }`; offers carry `url`,
  `domain`, `price`, `availability`. The adapter maps each offer URL to a
  `crossmint:<url>` item id.
- `commerce/src/merchants/crossmint/adapter.ts` — `search` delegates to the
  Channel3 catalogue; `quote` / `startOrder` run Crossmint Agent Checkouts (a
  task with the product URL, delivery address, quantity and cap; polls the
  checkout; pays with the Crossmint vault card).
- `commerce/src/merchants/ucp/client.ts` — `discoverUcp(origin)` reads
  `/.well-known/ucp`; `UcpMerchant` speaks JSON-RPC MCP to the store's UCP
  endpoint: `tools/list`, `search_catalog`, `get_product`, `create_cart`,
  `create_checkout`, `get_checkout`, `complete_checkout`, `get_order`. Sends
  `meta["ucp-agent"].profile`.
- `commerce/src/merchants/ucp/profile.ts` — our agent profile, served at
  `/.well-known/agent.json`.
- `commerce/src/merchants/resolver.ts` — `StoreResolver.resolve(address)` returns
  a tier: `ucp` | `adapter` | `browser` | `unsupported`, caching the profile.
- `commerce/src/merchants/ucp/buy.ts` + `commerce/src/payments/sapiom.ts` —
  `POST /v1/stores/buy`, which buys at a UCP store through Sapiom's UCP rail.
  Sapiom is not the card rail we use (Crossmint is), so this path is not the one
  to build on.

## What Shopify UCP actually offers (as documented)

- **Profile:** every Shopify storefront publishes `/.well-known/ucp` and answers
  MCP at `https://{shop-domain}/api/ucp/mcp`. The agent sends its own profile URI
  in `meta["ucp-agent"].profile` on every call; Shopify fetches and validates it
  and negotiates the capability intersection.
- **Catalog:** Global Catalog at `https://catalog.shopify.com/api/ucp/mcp`
  (`search_catalog`, `get_product`, `lookup_catalog`), across all Shopify
  merchants, clustered by UPID; Storefront Catalog at `https://{shop}/api/ucp/mcp`
  for one merchant. `search_catalog` accepts `filters.ships_to.country` and
  `available: true`. Global Catalog is rate limited at 5 req/s per client;
  anonymous traffic shares one IP limit and is not for production.
- **Cart MCP:** `create_cart`, `get_cart`, `update_cart` — long TTL, for
  iterating on line items and localization before buying.
- **Checkout MCP:** `create_checkout` (optionally from `cart_id`),
  `get_checkout`, `update_checkout`, `complete_checkout`, `cancel_checkout`.
  Checkout sessions are short-lived; `create_checkout` returns `id`, `status`,
  `totals`, `messages`, `continue_url`. `complete_checkout` requires a Bearer
  token and `meta["idempotency-key"]`; when the merchant requires buyer review it
  returns `requires_escalation` and the buyer finishes on `continue_url`.
- **Order MCP:** `get_order` for on-demand reads, plus order webhooks for
  lifecycle changes.
- **Trust tiers:**
  - *Anonymous*: catalog, cart, checkout create/get/update/cancel; no
    `complete_checkout`; lowest limits.
  - *Signed*: same tools, higher limits (HTTP Message Signatures, e.g. RFC 9421).
  - *Token*: Bearer token from `POST https://api.shopify.com/auth/access_token`
    with Dev Dashboard client id/secret (60-minute TTL); `complete_checkout` only
    when the token is granted permission to complete purchases; token-tier
    requests must also send `Shopify-Buyer-IP`.

## Routing: which rail quotes and buys a `crossmint:<url>` item

1. Resolve the URL's origin and call `discoverUcp(origin)` (cached; 404 = not
   UCP).
2. If the store publishes UCP with `dev.ucp.shopping.checkout` → **UCP rail**:
   - **Quote:** `create_checkout` (or `create_cart` → `create_checkout`) with the
     store's variant id, quantity, buyer context (country/currency from the
     person's saved location) and delivery address when known. Totals and
     `messages` come from the store's own checkout; nothing is computed here.
   - **Buy:** after the person approves, `complete_checkout` with the idempotency
     key. If the store answers `requires_escalation`, or we do not hold a token
     tier with permission to complete, hand `continue_url` to the person as the
     payment page — the same rule as today: the only link we send is the payment
     page.
   - **Status:** `get_order` (and order webhooks when registered).
   - Any UCP failure (variant not found, store refuses, protocol error) falls
     back to Crossmint for that item.
3. Otherwise → **Crossmint rail**, exactly as today.

### The hard part: from a Channel3 offer URL to a UCP variant id

Channel3 returns offer URLs, not Shopify variant GIDs. A UCP checkout needs
`item.id` = `gid://shopify/ProductVariant/<id>`. Ways to get it, in order:

1. The offer URL carries `?variant=<numeric id>` → `gid://shopify/ProductVariant/<id>`.
2. Storefront Catalog `search_catalog` / `get_product` on the store's
   `/api/ucp/mcp` using the product handle from `/products/<handle>` or the
   product title; match the variant by title/options/price.
3. If neither resolves cleanly, do not guess: fall back to Crossmint, which
   takes the URL directly.

## Discovery: Channel3 and Shopify Global Catalog side by side

- Channel3 stays the default discovery shelf: it covers all retailers, not only
  Shopify, and its offers already map to `crossmint:<url>`.
- Shopify Global Catalog is a candidate second source (or fallback when Channel3
  returns nothing): it returns Shopify products with variants and prices and
  supports `ships_to.country`, which fits the saved-location work. Its items
  would carry the store domain and variant id, so a UCP quote needs no URL
  parsing.
- For a named Shopify store (a pasted `*.myshopify.com` or store link),
  Storefront Catalog + Cart/Checkout MCP is the direct path.
- Production traffic needs the agent profile published at a public https URL
  (the Railway host) and, for rate limits, a token-tier app.

## Payment: who pays

- Crossmint is the card rail (`COMMERCE_CARD_VAULT=crossmint`).
- UCP `complete_checkout` needs a payment instrument the store accepts. With a
  token tier that has permission to complete purchases, the agent completes with
  the vault card through the UCP card payment handler. Without that permission,
  `complete_checkout` escalates to `continue_url` and the person pays on the
  merchant's checkout.
- So the realistic first step is **UCP for quote + checkout creation + handoff
  (`continue_url`), Crossmint for payment when the store does not let the agent
  complete**. Once Shopify grants token-tier complete permission (or the card
  payment handler is wired), `complete_checkout` with the Crossmint vault card
  becomes the fast path.
- Sapiom's `UcpPurchases` is not the rail we use; `/v1/stores/buy` should be
  rewired to the Crossmint vault or left as a separate path.

## Phases

- **Phase 0 — groundwork (small):** serve the agent profile at `/.well-known/ucp`
  as well as `/.well-known/agent.json`; add `update_checkout`,
  `cancel_checkout`, `get_cart`, `update_cart`, `lookup_catalog` to
  `UcpMerchant`; support the `Shopify-Buyer-IP` header; pass
  `config: { country, currency }` to `search_catalog`; keep `discoverUcp` cached
  per origin.
- **Phase 1 — UCP as a quote rail for Shopify links:** when a `crossmint:<url>`
  origin publishes UCP, resolve the variant id and quote via `create_checkout`;
  return the store's own totals; fall back to Crossmint on any failure. Tests
  against a local UCP fixture server (JSON-RPC MCP over HTTP).
- **Phase 2 — UCP checkout handoff:** after approval, `complete_checkout`; handle
  `requires_escalation` → `continue_url` as the payment page; `get_order` for
  status; order webhooks for updates.
- **Phase 3 — Shopify Global Catalog as a discovery source:** add a `shopify`
  shelf behind the same `/v1/search` fan-out, filtered by the person's country
  (`ships_to`), returning items that carry the store and variant id; Channel3
  stays the default and the fallback.
- **Phase 4 — token tier + `complete_checkout`:** register a Shopify Dev
  Dashboard app (client id/secret), fetch Bearer tokens, send
  `Shopify-Buyer-IP`, request permission to complete purchases; then
  `complete_checkout` with the vault card for a fully agentic purchase. Until
  then, escalation/handoff is the rule.

## Open questions

1. Which comes first: UCP quote/handoff for Shopify links (Phase 1–2), or
   Shopify Global Catalog discovery (Phase 3)?
2. Do we register a Shopify Dev Dashboard app for token-tier access (needed for
   `complete_checkout` and higher rate limits)? That needs Shopify partner
   credentials.
3. Item id shape for UCP items: keep `crossmint:<url>` (routing by origin) or
   add `ucp:<origin>/<variant gid>`?
4. Payment handler: attempt `complete_checkout` with the Crossmint vault card
   (needs Shopify permission and card payment handler support), or always hand
   off `continue_url` for now?
5. Should Shopify Global Catalog replace Channel3 for Shopify merchants or run
   beside it?
