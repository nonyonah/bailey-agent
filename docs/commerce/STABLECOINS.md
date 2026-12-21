# Paying with stablecoins

Two ways a purchase can be paid, and they are not the same product. One spends
the card a person already has; the other spends a balance they fund with USDC.

## The two paths

**Vault — the person's own card.** The card is added once on Agentcard's page,
encrypted on the person's device with their passkey, and never seen by us or by
Agentcard. At checkout the vault swaps in the real card after the person approves
with their passkey. They keep their points and their right to dispute. This is
what Chowdeck, Konga and opencommerce use today.

**Issuing — a card we fund.** Agentcard issues a single-use Visa sized to the
order, funded from a balance held in **USDC on Base**, settling instantly. The
card is accepted wherever Visa is, which is why it is the rail for a merchant the
vault has no manifest for. `commerce/src/payments/vault.ts` already issues these:
`prepare` creates the card with a limit derived from the approved total, and
`placeholder` reads its credentials at the payment form.

## What is built

| Piece | State |
| --- | --- |
| Issue a single-use card sized to an approved total | Built (`AgentcardVault.prepare`), limit in US cents with 10% FX headroom |
| Read its credentials at the form, never keep them | Built (`placeholder`), injected into the page and dropped |
| Know whether it was charged | Built (`status`), `closed/used` means paid |
| Person's own USDC wallet on Base | Built (`stocks/walletstore.ts`, Privy per person) |
| Move USDC between wallets | Built (`swaps/transfer.ts`, `stocks/buy.ts` transfer path) |
| **Fund the Issuing balance from the person's USDC** | **Not built** — the missing leg |
| KYC for Issuing | Agentcard's, per user; not wired into our flow |

So the stablecoin story is one transfer short: a person's USDC on Base has to
reach the Agentcard Issuing balance before a card can be issued against it.

## The missing leg, concretely

1. Ask Agentcard for the deposit address or funding intent for the organisation's
   Issuing balance (their docs cover funding; the exact endpoint needs checking
   against the live API).
2. Move USDC from the person's own wallet to it, with the same approval shape the
   stock transfers already use: a passkey over the exact amount, then a signed
   transfer from their wallet.
3. Record the funding as its own event, so a purchase that fails after funding is
   visible as "funded, purchase failed" rather than a missing balance.
4. Size the card from the funded amount, not from a naira conversion, once the
   balance is in dollars.

## Why this matters for the product

- **It removes the card from the loop for people who want that.** No issuer FX
  spread, no card decline for a foreign merchant, no dependence on a naira card
  being accepted abroad.
- **It makes the limits real.** A funded balance is a hard ceiling in a way a card
  limit is not: the money is already there.
- **It is the only path that works for a person with no card**, which is a large
  part of the market we are aiming at.

## Risks to keep in front

- **Funding is irreversible in a way a card charge is not.** A refund from a
  merchant returns to the card, not to USDC, and not at the same rate. Say so
  before the person funds.
- **KYC is not optional.** Issuing requires it per user; a flow that skips it will
  fail at the first real card.
- **Two ledgers, one balance.** The USDC balance and the card's spend have to
  reconcile, or a person will see money in two places and trust neither.
- **Custody.** A funded balance held by a third party is their risk as much as
  ours; the docs should say who holds it and what happens if they fail.
