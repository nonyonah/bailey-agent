# Bailey agent wallets and payouts

Owner direction: each agent gets its own wallet, and the money is always the user's.
This note states who holds which key, what the code enforces, and what has not been
verified. The wallet provider is Privy, reusing the existing Bailey app.

## Who holds which key

| Key | Held by | Can it move funds alone? |
| --- | --- | --- |
| User's passkey / user signing key | The person, on their own device | Yes, for their own wallet. This is the ownership key. |
| Privy app secret | Root-only service environment (`/etc/bailey`), never the model, never this repository | No. It authenticates the API, not a wallet owner. |
| Delegated signer authorization key | Root-only operator environment | Only within the policies attached to it: per-payment and daily ceilings, and an allowed-recipient list. |
| Paycrest API key | Root-only operator environment | No. It creates payout orders for funds the user's wallet sends. |

**The wallet's owner is the user.** `AgentWallets.provision` refuses any wallet whose
owner is not the user, so an app-owned wallet cannot be created by accident. We
never hold a key that can move funds alone: the backend signer is a delegated
signer with limits, and the user can pause or revoke it at any time.

No key material is stored in the wallets database: it holds wallet ids, public
addresses, limits, salted recipient hashes and spend records. Tests assert this.

## Phase A — wallet, limits, pause, revoke

`bailey/commerce/wallets.py` implements the limits twice on purpose: once on the
provider (a policy on the delegated signer) and once in our code, so a bug in one
is not the only thing stopping an overspend. Enforced:

- per-payment ceiling and a rolling 24-hour ceiling, in kobo;
- an allowed-recipient list (stored as salted hashes);
- pause (stop new payments, keep the wallet) and revoke (remove the agent's
  authority entirely);
- one wallet per user, and no reassignment without an explicit revoke first.

## Phase B — Paycrest payout to the user's own bank account

`bailey/commerce/paycrest.py` treats the payout as a rail behind one interface:

1. `institutions()` — the provider's own NGN institution list.
2. `verify()` — the provider resolves the account holder name. If it cannot name the
   account, we refuse to pay it.
3. `quote()` — the rate comes from the provider's own rate endpoint; the payout NGN
   is that rate times the amount, never a model's arithmetic.
4. `prepare()` — freezes the terms and asks the person, showing the **verified
   account name and the exact amount**. Wallet limits are checked here.
5. `approve()` — operator-only, bound to the exact terms hash, expiring in 90 seconds.
6. `settle()` — creates the Paycrest order. The account passed in must hash to the
   approved account, so a changed recipient stops the payout and asks again.

The account number itself is not stored in the payout database: only its salted hash
and a masked display. `settle()` takes the account again from the caller and proves
it matches before creating the order.

## Phase C — payout to a merchant's checkout account

Same rail, `direction: 'merchant'`. This is what lets a bank-transfer checkout (a
Jumia virtual account, for example) be paid from the wallet instead of by hand. The
approval screen must name the merchant and the exact total, and the merchant's own
page is still the source of truth for the amount.

## What is verified, and what is not

Verified locally by tests: limits, pause, revoke, owner-check, hashed recipients,
provider-name resolution, terms-bound approval, recipient-change refusal, merchant
direction, and that no key material reaches the database.

Not verified: live Privy user-owned wallet creation, signer policy enforcement in
Privy itself, and any live Paycrest payout. Paycrest documents mainnet-only order
testing and requires approved or pending KYB on the sender account. No money has
moved. Treat the payout path as a tested rehearsal until the operator records live
evidence in `docs/ACCEPTANCE.md`.
