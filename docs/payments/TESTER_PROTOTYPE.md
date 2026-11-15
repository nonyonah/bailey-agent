# iMessage / Base Sepolia tester prototype

Requested 15 November 2026. Nigeria only, iMessage first, Telegram later.
This is a **testnet and simulated-fiat prototype**, not an all-phases production launch.

## What a tester can do

1. Receive an operator-issued private invitation and enroll a real passkey.
2. Ask Bailey in iMessage: “Show my test payment account.”
3. Ask: “Prepare test funding with 10 USDC.” Bailey returns immutable simulated
   terms and a 90-second review link. No money moves from a chat approval.
4. Open the review link, inspect the terms, and verify the enrolled passkey.
   The ledger debits 10.10 SIM_USDC and credits 15,000 SIM_NGN to a **demo bank**.
   The rate and fee are fixtures, not real Paycrest pricing.
5. Ask: “Show the test shop”, then “Buy the demo notebook.” Approve on the same
   review site and inspect the simulated receipt in chat using `test_status`.
6. Ask Bailey to stop test payments, or use the review page's pause button.
   This cancels unexecuted proposals and blocks new ones.
7. Optionally open the review site in a wallet-enabled browser, connect a Base
   Sepolia wallet, read test balances, and sign a fixed 0.01 test-USDC self-transfer.
   The wallet is user-controlled; no server or model receives its keys.
8. Ask “What is my wallet address?” or “Check my wallet balance.” The Privy
   lookup is bound to the authenticated sender, with no shared-wallet fallback.
9. After private signer setup and test-USDC funding, ask “Prepare a sponsored
   testnet self-transfer.” Review 0.01 test USDC, Base Sepolia and your own
   destination address, then approve with your passkey. The page polls status
   through authorization, broadcast and a verified onchain receipt. Ask Bailey
   for `test_status` to read the same persisted result in chat.

Each invited user receives 100 SIM_USDC. Simulated bank balances are separate
from card balances; no real card is vaulted or credited. The demo subscription
catalog item is a one-off rehearsal purchase, not an unattended renewal mandate.

## What is real and what is simulated

| Component | Implementation |
| --- | --- |
| iMessage agent tools | Existing Photon adapter; verified task-local sender binding |
| Review identity | Operator invite, single-use redemption, secure HttpOnly session, real WebAuthn verification |
| Approval | Origin/RP/UV verification, expiring challenge, immutable terms hash, atomic consumption |
| Ledger | Per-user integer postings balanced by asset/event; atomic settlement and rolling budgets |
| Limits | Fixed prototype per-request ceiling and separate daily/weekly/monthly funding/purchase ceilings |
| Kill switch | Pauses new actions and cancels unsubmitted approvals. An in-flight or broadcast transaction cannot be recalled. |
| Base Sepolia | Real public balance reads; deployed sponsored 0.01 test-USDC self-transfer queue, passkey gate and exact USDC event verification; private signer setup/owner acceptance pending |
| Wallet custody | Individual Privy wallet mapping; owner-approved replacement activated. Owner private key saved outside repo. App secret must be installed privately in the separate worker. See [Privy setup](PRIVY_SETUP.md). |
| Paycrest | Public mainnet rate/institution reads only; NGN payouts in tester flow are simulated |
| Card funding | An issuer-supported associated account or card app may be used later; no verified route implemented |
| Merchant checkout | Two allowlisted demo catalog items only; no Crossmint/Sapiom execution |
| Subscriptions/automation | Not enabled; requires explicit mandate design and provider verification |

**Paycrest documents mainnet-only order testing.** Do not send Base Sepolia tokens
to a Paycrest mainnet receive address or interpret a demo receipt as a payout.

## Run locally

```sh
python3 -m venv .venv-payments
.venv-payments/bin/python -m pip install -r bailey/payment_service/requirements.txt
.venv-payments/bin/python -m bailey.payment_service.server invite 'photon:<verified-identity>'
.venv-payments/bin/python -m bailey.payment_service.server serve
```

Open the private invitation printed by the operator command. Local development
uses exactly `http://localhost:8765`; hosted usage requires a configured HTTPS
origin and RP ID. Changing the hostname requires new credentials; no cross-origin
passkey migration is assumed. Never commit invite links or database files.

The CLI defaults to ignored `local/payments/testers.db`. The deployed service
uses a private Hermes data subdirectory configured by `BAILEY_PAYMENT_DB`.
`BAILEY_PAYMENT_ORIGIN` is shared by agent tools and the service. Neither setting
contains a payment credential. The web process has no model or Paycrest API key.

```sh
.venv-payments/bin/python -m unittest discover -s tests
node --check bailey/payment_service/static/app.js
```

The crypto suite constructs real signed authenticator assertions and registration
responses, including invalid-signature/origin/UV cases. A physical-device passkey
ceremony and a wallet-signed testnet transaction still require owner acceptance.
Default Python without payment-service dependencies skips the crypto cases;
release acceptance must use the dedicated environment with no skips.

## Inviting other people

Invitations are an operator action, not an AI tool. They must be bound to each
person's actual Photon sender identity. Passing someone else's user ID in a prompt
cannot select their ledger or proposals. Group contexts are rejected.

**Do not broaden the existing owner-only gateway allowlist as an onboarding shortcut.**
It currently also contains personal Gmail, calendar, task and memory integrations.
Testers require an isolated payment-only Hermes profile/routing configuration before
being admitted to chat, as well as an invitation. Until that is configured and
verified for named identities, the deployment remains owner-only.

Initial enrollment invitations expire in 15 minutes; sessions expire in one hour.
Login then uses the passkey and tester ID. There is no password/PIN or automatic
lost-device recovery fallback. Recovery, unpausing and account removal are operator
procedures and must be documented before a wider cohort. Testers should use only
synthetic purchasing information and testnet wallets.

## Next acceptance and remaining phases

- Owner verifies enrollment and the funding → shopping → status → pause flow in iMessage.
- Verify a real wallet/browser combination and a testnet self-transfer receipt.
- Supply named testers and configure payment-only identity/profile routing; prove
  rejection of unknown senders and absence of personal assistant data/tools.
- Extend recovery scenarios, independently review authentication/service hardening,
  and add monitoring/backup/restore exercises before public testing.
- Live Paycrest orders, a restricted wallet signer, supported existing-card funding,
  real merchant checkout, refunds/disputes, standing mandates and wider coverage
  remain separate work and evidence gates. A testnet-only build cannot prove fiat
  settlement or real-card acceptance.

Sources: [Base network details](https://docs.base.org/get-started/connect-to-base),
[Circle test USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses),
[Paycrest integration/testing](https://docs.paycrest.io/implementation-guides/sender-api-integration),
[WebAuthn library](https://duo-labs.github.io/py_webauthn/overview.html).


## Deployment evidence — 15 November 2026

The review service and gateway are deployed on the existing InstaBox host.
All **95 tests passed both locally and in the dedicated server environment**, with
no crypto/HTTP skips. Native plugin, tool-policy and account-contract checks passed.
The public HTTPS health endpoint reports `TESTNET_AND_SIMULATION` and live payments
false. The operator verified task-local phone and email sender bindings to one
owner account. No guest identities were enabled. The owner's private enrollment
link was issued; physical-device enrollment and the iMessage round trip await
owner acceptance. Invitations and personal identities are stored only in private
server files, not this repository.

The web service supports a reverse proxy's `X-Forwarded-Host`; request Origin and
WebAuthn RP/origin verification remain fixed to the configured public HTTPS origin.
Hermes's native destructive-slash confirmation preference is accepted as UI state
without broadening the permitted tool catalog. The integration currently relies
on pinned task-local Hermes session APIs; upgrades must repeat sender-isolation
and plugin validation checks.

## Operator recovery and hosting

The operator can inspect accounting and resume a paused test account using the
private terminal; neither operation grants mainnet authority:

```sh
.venv-payments/bin/python -m bailey.payment_service.admin audit 'photon:<identity>'
.venv-payments/bin/python -m bailey.payment_service.admin resume 'photon:<identity>' --reason 'Reviewed test pause and passed audit'
```

Use the same `BAILEY_PAYMENT_DB` as the deployed service. Resume requires a clean
ledger and an enrolled passkey, and records an operator event. It does not revive
cancelled proposals; request a fresh one. There is no automated passkey replacement
or recovery bypass.

InstaBox Free can pause or reach its runtime cap. Opening the HTTPS review site can
wake an idle-paused box; an iMessage alone does not guarantee that. This deployment
is for development/owner testing, not continuous payment operations. Encrypted
off-box backup, restore drills, independent security review and guest-profile
isolation remain launch gates rather than completed capabilities.


## Owner device acceptance

The owner completed real passkey enrollment and confirmed the iMessage funding
round trip: 10 USDC fixture proposal → external review/passkey approval →
89.90 SIM_USDC wallet balance and 15,000 SIM_NGN demo-bank balance. No testnet or
mainnet transfer was represented as this simulated payout. Shopping and the
optional wallet check are tracked separately; do not infer acceptance from funding.
