# Merchant plugin: WooCommerce, Bumpa and Shopify

A plan, not code. It fixes the one fork that decides everything after it, and it
says what has to be confirmed with each platform before a line is written.

## What each platform actually offers

Read from their own docs on 4 December 2026.

**WooCommerce** has a Store API that creates a real order and takes the payment.
`POST /wc/store/v1/checkout` takes the cart, the billing and shipping addresses
and a `payment_method`, and answers with `payment_result.redirect_url` — the
merchant's own gateway page. It also accepts `expected_total` in minor units and
rejects the order with a 409 when the total it calculates no longer matches, which
is the same guard we already keep at the quote. The endpoint needs a Nonce or a
Cart Token, and it is unauthenticated by design: it is the store's public
headless checkout, not an admin API.

**Bumpa** has a REST API at `api.getbumpa.com/api/commerce/v1`, authenticated with
an `X-Api-Key` from the merchant's dashboard, covering products, orders with
payment status and fulfilment, customers, inventory and webhooks
(`order.created`, `payment.received`). It is in public beta with public and
secret key scopes.

**Shopify** builds a cart through the Storefront API and hands back a
`checkoutUrl`; the person pays on Shopify's own checkout. Checkout UI
customisation is Plus-only, and prefilling the checkout from a URL no longer
works, so the person arrives at Shopify with nothing carried over but the cart.

## The fork

Whose keys create the charge.

A WooCommerce store with the Paystack or Flutterwave plugin already configured
takes the payment on its own gateway, and the Store API hands us the redirect
URL. Our rail is redundant on that path. The alternative — charging on our own
rails — means holding a merchant's processor secret to create charges on their
account. The money is still theirs and still goes to them, but the secret is
ours to lose, and a leak there is a leak of their ability to charge their own
customers. That is the kind of custody this product exists to avoid, even though
the funds never sit with us.

**The plan picks the store's own checkout for all three platforms in v1.** We
never hold a merchant's payment-processor secret. What we hold is a scoped store
credential where the platform requires one — Bumpa's `X-Api-Key`, a Shopify
Storefront token — because there is no unauthenticated way in. Those are read
scopes on a catalogue and a cart, not the ability to charge anyone.

The Paystack and Flutterwave rails stay in the product for the case that is not
this one: a merchant who asks us to take the payment, and hands over a scoped
key knowing what it is. That is Phase 2, behind a flag and a per-merchant
encrypted credential, and it is not required for a single store to go live.

## What an adapter does

One module per platform, implementing the `MerchantAdapter` we already have, with
`modes: ['handoff']` and `rails: ['bank_transfer']` — because the store takes the
payment, so there is no processor rail for us to call and no browser for us to
drive.

- **`search` and `item`** read the store's API. This is the real win: exact
  titles, exact prices and variants, no page reading, no bot protection, no
  Playwright, no session. A store that has an API gets the fast path the Jumia
  adapter can never have.
- **`quote`** builds a cart through the store's API and reads the totals the store
  states — subtotal, delivery, fees, total, `total_is_final` true, because the
  store calculated it. `expected_total` on the checkout call then binds the
  order to that number, so a total that moved between quote and order is refused
  by the store itself.
- **`startOrder`** places the order and returns the store's own checkout URL as
  the receipt. The person pays on the merchant's page, exactly as Jumia's handoff
  does today, and the approval link still gates it: no URL exists until the person
  approves the terms.
- **`getStatus`** reads the store's order status by id. It maps to our states with
  the same function the Jumia adapter uses, so a status the platform invents is
  `unknown`, never `placed`.

## How a merchant opts in

A merchant is a row, and a store we have not been told about is a store we do not
call. The console gets a merchant section — store URL, platform, credential — and
the address joins the adapter's allowlist exactly as the Jumia host does. There
is no discovery, no probing of arbitrary stores, and no "find all WooCommerce
sites".

Credentials go in encrypted storage under the same key material as browser
sessions: AES-256-GCM, one row per merchant, deletable from the console, never in
the database unencrypted and never in a log. Bumpa's key and a Shopify Storefront
token are both read scopes; neither can charge a card.

## Settlement

All three platforms send webhooks. Our existing receiver takes an HMAC over the
raw body and a per-developer secret; a merchant webhook needs a second receiver
with a per-merchant secret, because it is a different signer with a different
scheme. Each platform signs differently — WooCommerce signs with a secret we set
when the webhook is created, Shopify signs with an HMAC-SHA256 of the raw body in
a header, Bumpa's scheme has to be confirmed — so each adapter declares how its
webhooks verify, and the receiver refuses anything it cannot verify.

That receiver replaces polling for these merchants: `order.created` and
`payment.received` move an order without a browser run and without the worker
guessing. The worker still runs for Jumia and for anything left unresolved.

## Build order, with the test for each step

1. **Credential storage.** Encrypted per-merchant credentials under the existing
   key. Test: a stored value never appears in the database file in plaintext, a
   wrong key refuses to open, deleting revokes.
2. **WooCommerce adapter, read side.** `search` and `item` against a fixture store
   that speaks the Store API's shapes. Test: exact prices from the fixture, a
   product that is out of stock is refused, pagination is bounded.
3. **WooCommerce order side.** `quote`, `startOrder`, `getStatus` with
   `expected_total`. Test: a total that changed between quote and order is
   refused; the checkout URL is the one the store returned; an order the store
   shows as pending reads `pending`, never `paid`.
4. **WooCommerce webhook receiver.** Test: a valid signature moves the order, a
   forged one is refused with no state change, a replay inside the window is
   refused, one outside it is refused.
5. **Bumpa adapter**, same three surfaces plus its own webhook scheme. Test: as
   above, against Bumpa's documented shapes.
6. **Shopify adapter.** Cart to `checkoutUrl`, no prefill assumed. Test: the cart
   is the one we asked for, the checkout URL is the store's own, and a cart the
   store rejects is reported as unsupported rather than retried.
7. **Console merchant section.** Add, edit, rotate and delete a merchant, with the
   allowlist showing what we may call.

Steps 1–4 are the ones worth doing first, because a second store working
end-to-end proves the interface. Bumpa and Shopify follow the same shape and are
mostly the shapes of their own JSON.

## What must be confirmed before code

- **WooCommerce:** that a store's Store API is reachable with a Cart Token from a
  server we control, and what rate limits we should expect. The docs describe the
  endpoints but not what a store's host does to a client that is not a browser.
- **Bumpa:** whether an API key is available on the plans our merchants are on,
  what the webhook signature is, and what "payment status" covers when the store
  uses Bumpa Pay versus Paystack.
- **Shopify:** whether a Storefront token can be issued per store by the merchant
  themselves, or needs an app review; and whether a cart created by an API client
  expires in a way that matters between quote and order.
- **All three:** what each platform's terms say about an agent creating orders on
  a person's behalf. Jumia's answer was the merchant's login; these three have no
  such gate, which is why their terms decide the shape of the approval, not just
  the access.

## Size

Steps 1–4 are roughly four days: the credential store, one adapter against a
fixture, and a webhook receiver that refuses what it cannot verify. Bumpa and
Shopify add about a day each once their fixtures exist. The console section is
half a day. The open items above are the ones that can change the estimate, and
they are all questions for the platforms rather than work in the repository.
