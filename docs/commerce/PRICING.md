# Pricing

What a purchase costs us, what we could charge for, and what to do first. Numbers
are per completed order unless stated otherwise, and every one of them is a
decision the owner makes — this page exists so the decision is made with the real
costs in front of it.

## What a purchase costs us today

| Leg | Cost | Notes |
| --- | --- | --- |
| opencommerce (US and global stores) | **1% of the order** | Agentcard's fee, charged per completed order. Flights included. |
| Agentcard Vault (the person's own card) | **free to 5,000 users** | Then per-user pricing; check the dashboard before the limit matters. |
| Agentcard Issuing (a card we fund) | **1% of each live purchase** | Plus the USDC funding leg; see [STABLECOINS.md](STABLECOINS.md). |
| FX, naira to dollars | **~1–3%** | The issuer's spread on a naira card charged in USD, or ours when we convert. `COMMERCE_NGN_PER_USD` is the rate we size cards against, with 10% headroom. |
| Browser runs (Chowdeck, Konga) | **compute, no fee** | Our own hosting; the store charges the person directly. |
| Merchant affiliate (Jumia, when on) | **income** | Not a cost; a rebate. |

So a $20 US order through opencommerce costs us about $0.20 plus FX. A naira
Chowdeck order costs us compute and nothing else.

## What we could charge for

1. **A flat service fee per order.** Simple to explain, easy to resent. 2–3% of
   the order, or a flat ₦200/$1, whichever is higher.
2. **A subscription.** ₦2,000–5,000 a month for unlimited agent shopping, with
   the per-order fees absorbed. Predictable revenue, but it asks for money before
   the person has had value.
3. **An FX spread.** Quote the naira price at our rate rather than the issuer's,
   and keep the difference. Invisible, and the easiest to be accused of hiding.
4. **Free, with limits.** No fee, low caps, and the cost of opencommerce absorbed
   as customer acquisition. Honest, and the fastest way to learn whether people
   use it at all.
5. **Merchant-side.** Charge stores for placement or a rebate share. Only
   credible once we send volume, which is the thing we do not have yet.

## Recommendation

**Start free with limits, and price the second version on evidence.**

- Free while the agent is unproven: caps of ₦50,000 per order and ₦200,000 a
  month, which is what the limits page already enforces.
- Absorb the 1% opencommerce fee. At the volumes a first cohort produces it is
  noise, and charging it now would make the first experience feel taxed.
- Publish the fee we pay, and say plainly that it is absorbed while we learn. That
  is a promise we can keep and a number we can change with notice.
- Once there is repeat usage, move to **2% per order with a ₦200 minimum**, which
  covers opencommerce plus FX and leaves a margin. Keep the subscription idea for
  people who order weekly or more.

What not to do: an FX spread. It is the one model where the person cannot check
our number, and it would undermine the reason anyone trusts an agent with a card.

## What has to be true before charging

- The order actually completes: a placed order with the store's own confirmation,
  not an approval link.
- The person can see what they paid and why, in the same thread.
- Refunds and disputes have a path, because a fee on an order that is later
  refunded is a support ticket.

## Open questions for the owner

1. Free-with-limits, or a fee from the first order?
2. If a fee: flat, percentage, or subscription?
3. Do we absorb the opencommerce 1%, or pass it through as a line on the receipt?
4. Naira pricing for a USD order: our rate, or the issuer's?
