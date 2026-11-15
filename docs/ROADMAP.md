# Development roadmap

The stablecoin payment product below is Bailey's current intended direction,
based on the [new scope](STABLECOIN_SCOPE.md) and
[feasibility research dated 15 November 2026](research/STABLECOIN_FEASIBILITY_2026-11-15.md).
These phases supersede the old personal-assistant phases, retained at the end for
history. **Phases 0–1 have started locally; live payments remain disabled.**
See the [decision register](payments/PHASE0_DECISIONS.md) and
[offline demo](payments/DEMO.md). Neither phase has passed its exit gate. Provider and regulatory assumptions must be revalidated before launch.

## Confirmed prototype constraints — 15 November 2026

Nigeria only; Paycrest selected and KYB completed per owner; Base only; Verve
excluded. USDC is a provisional demo default. The current executable increment is
[the terminal prototype](payments/DEMO.md): public rate reads plus persistent
simulated NGN bank payouts. Direct existing-card funding remains unverified and
card shopping remains a later integration. Historical Verve alternatives below
are excluded from this prototype.

## Current testnet increment

The owner requested Base Sepolia and iMessage for testing. See the
[tester prototype](payments/TESTER_PROTOTYPE.md). Parts of Phases 2, 3 and 5 now
have prototype implementations: real passkey verification, per-user simulation
ledger/limits, testnet wallet helpers and a mock merchant catalog. This does not
close their live-provider exit gates. Paycrest has no documented testnet payout;
fiat and shopping remain simulated. Multi-tester chat access requires isolated
payment-only routing and named identities; the owner-only allowlist is retained.

Latest deployment: per-user Privy wallet/address isolation, exact public balances,
passkey-approved 0.01 USDC self-transfer queue on Base Sepolia, sponsorship requests,
receipt-event checks and browser status polling are installed. All 109 tests
passed locally and on the box. The replacement owner wallet is mapped; private
signer credential setup, new test-USDC funding and the live sponsored check remain
pending. These are Phase 3 prototype increments, not completed production gates.

Session handoff: the owner reports private signer setup complete and chose to
defer funding and the sponsored check until the next session. New transport
tests and operator reconciliation are prepared in source, pending deployment.

## Delivery sequence

| Phase | Outcome | Dependency |
| --- | --- | --- |
| 0 | Prove a permitted, commercially supported route for one existing card program | First decision gate |
| 1 | Working chat demo with simulated money and provider adapters | Can start while Phase 0 confirmations are pending |
| 2 | Secure identity, passkeys, ledger and deterministic controls | Phase 1 |
| 3 | Restricted wallet and stablecoin authorization flow | Phase 2; selected asset/chain |
| 4 | Verified stablecoin-to-existing-card funding | Phase 3 plus Phase 0 live clearance |
| 5 | Verified purchases using that same existing card | Phase 2 plus selected commerce provider; sandbox work can run alongside Phases 3–4 |
| 6 | Combined flow, recovery, reconciliation and production readiness | Phases 4–5 |
| 7 | Small, supported closed pilot | Phase 6 acceptance and explicit launch decision |
| 8 | Bounded automation and subscriptions | Pilot evidence and approved mandates |
| 9 | More cards, merchants and eligible channels | Repeat coverage and risk gates per expansion |

No phase is complete because its happy path works once. Each exit gate requires
recorded evidence, including failure handling. A prototype can use mocks while
partner access is pending; that does not establish production feasibility.

## Phase 0 — Validate the exact product and partners

**Deliver:** a decision record fixing one user market, existing issuer/card program
and eligible BIN cohort, card type/currency, stablecoin/chain, first merchant,
wallet authority model, funding provider and spending provider.

- Obtain written Nigerian legal advice on the activity, token, corridor, partner
  arrangement and applicable KYC/AML, sanctions, privacy and consumer obligations.
- Confirm commercial production access and crypto-originated settlement acceptance
  with the off-ramp and payout/issuer partner; record prefunding and liability.
- Confirm the same card program works with the commerce provider, including
  CVC/3DS, merchant restrictions and supported user residency.
- Resolve hosted collection and the approved vault-to-funding data handoff. Do not
  assume one provider's token works at another provider.
- Map custody, signing, policy changes, recovery and export rights. Choose an
  initial user-signed or narrowly delegated wallet model deliberately.
- Price gas, conversion, payout, checkout attempts, liquidity and support; define
  minimum viable transaction size and an initial pilot budget.
- Select an ordinary Telegram bot plus independent approval website as the
  proposed payment pilot interface, subject to policy review. Preserve the current
  iMessage/Slack assistant during planning; channel migration is separate work.

**Exit gate:** written support for the entire selected route, responsibility/data
flow map and a go/no-go decision. If no same-card route exists, pause the combined
promise and bring back alternatives; do not silently substitute newly issued cards.

## Phase 1 — Demonstrate the experience without moving money

**Deliver:** chat onboarding and a complete simulated journey:
“fund my card” → quote → approval preview → simulated funding receipt, followed
by “buy this” → cart preview → simulated checkout receipt.

- Reuse Hermes for intent and conversation; define narrow typed tools and provider
  interfaces. Keep payment decisions in deterministic services.
- Model separate funding and purchase states, fees, currencies, expiries, receipts
  and an explicit human-handoff path.
- Establish isolated development/test environments, synthetic card fixtures,
  per-user routing and mock wallet/off-ramp/payout/commerce adapters.
- Show declined, delayed, expired and unknown results honestly in chat. Define
  user-facing support and recovery flows before integrating live providers.

**Exit gate:** owner reviews the end-to-end demo; no real funds, card credentials
or production payment permissions are needed. Freeze the first pilot use cases.

## Phase 2 — Build the payment security and accounting foundation

**Deliver:** a separate payment service, consumer authentication and auditable
financial state. The existing Gmail approval CLI is not this security boundary.

- Enroll passkeys on a trusted site; bind chat identities to the correct user.
  Specify lost-device recovery, revocation and re-enrollment. Defer a custom PIN
  fallback until its separate security design is reviewed.
- Bind approval to immutable user, card reference, merchant, items, total,
  currency, fees, quote, nonce and expiry. Validate WebAuthn origin/RP/user
  verification, consume approval atomically, and reapprove changed terms.
- Prevent chat link previews from consuming approvals. A forwarded link alone
  must not authorize a payment; chat confirmation text is not sufficient.
- Implement per-transaction and rolling budget checks with atomic reservations,
  separate funding/purchase allowances, trustworthy merchant restrictions and
  a kill switch that stops new executor actions.
- Build a double-entry ledger with integer amounts and explicit asset precision,
  immutable audit events, provider references and reconciliation states.
- Separate executor credentials from model tools; enforce tenant isolation across
  passkeys, wallets, vault references, browser sessions and ledger records.

**Exit gate:** tests reject replay, cross-user access, concurrent overspending,
expired/changed approvals and revoked authority. Ledger invariants hold under
restarts and duplicate events. No raw PAN/CVC, secrets or session tokens reach
model context or ordinary logs.

## Phase 3 — Integrate one wallet and stablecoin

**Deliver:** balance reading, quote preparation and restricted transaction signing
for the chosen asset/chain. External-wallet connection alone grants no spending
permission.

- Implement the selected ownership/delegation model; enforce destination and
  token/amount restrictions at the signing layer where supported.
- Configure provider policies as a backstop while retaining application budget
  reservations. Verify actual chain/RPC coverage and concurrency limitations.
- Handle network fees, wrong asset/network, insufficient balance, expired quotes,
  chain confirmation requirements and transaction-status lookup.
- Exercise signing in test environments first. Any real transfer requires the
  Phase 0 clearance, a reviewed bounded test and explicit authorization.

**Exit gate:** permitted transactions and prohibited signing attempts behave as
specified; chain receipts reconcile with the ledger; lost/revoked authority stops
new signing. No claim that wallet policies control later fiat card purchases.

## Phase 4 — Prove funding of an existing card

**Deliver:** approved stablecoin conversion → settlement → eligible existing-card
credit, with a receipt and reconciled balances.

- Integrate the selected off-ramp and prefunded payout route, or an approved direct
  issuer funding route where available. Confirm card eligibility before funding.
- Collect card details only through the approved hosted path and implement the
  provider-approved funding credential handoff.
- Present rate, fees, card destination, expected amount and quote expiry before
  consent. Track settlement liquidity separately from customer accounting.
- Support signed/authenticated callbacks, status polling, idempotency and
  reconciliation of delayed, rejected, reversed or ambiguous payouts.
- Define recovery when conversion succeeds but payout fails; show where the funds
  are and who owns resolution. Never retry an unknown result blindly.

**Exit gate:** sandbox failure cases pass, then an explicitly approved small live
funding test credits the selected existing card and reconciles end to end. A
submitted API request is not proof that the card was credited.

## Phase 5 — Prove spending from that same card

**Deliver:** one-time hosted card linking and verified purchases at a small
merchant allowlist, using a selected commerce provider.

- Integrate Crossmint or Sapiom only after coverage is established. Do not use
  Paystack/Flutterwave collection tokens as assumed universal checkout credentials.
- Restrict the browser and vault handoff; isolate merchant sessions. Keep injected
  credentials outside model-visible DOM, screenshots and logs.
- Verify cart, merchant, currency, shipping/taxes and final total independently of
  untrusted page instructions before approval and again before execution.
- Handle CVC entry, issuer 3DS/OTP, CAPTCHA and manual takeover. A Bailey passkey
  does not replace issuer authentication.
- Require merchant order/payment evidence, not an agent's success message. Handle
  declines, changed prices, duplicate callbacks and unknown checkout outcomes.

**Exit gate:** a separately approved low-value live purchase on the same card
returns a verified merchant receipt; failure tests prevent duplicate charges and
unapproved totals. Start with simple one-off purchases; flights and recurring
commitments remain outside this phase.

## Phase 6 — Combine the legs and prepare operations

**Deliver:** a recoverable combined flow and an operable payment system.

- Connect approved funding and shopping without treating them as one atomic
  transaction. Explicitly show “funded, purchase failed” and other partial outcomes.
- Reconcile chain, settlement wallet, payouts, card payments and merchant orders;
  queue unmatched/unknown outcomes for an operator with bounded access.
- Implement refund, reversal, dispute and support procedures. Explain that a card
  refund does not automatically restore stablecoins or the original exchange rate.
- Use always-available hosting for execution and webhooks, durable queues, secret
  management, monitoring, alerts and incident response. The free sleeping VM can
  remain a development environment.
- Complete encrypted storage/backups and a restore drill for financial state;
  the old private-assistant deferrals do not establish payment launch readiness.
- Review PCI responsibilities, privacy/retention, access controls, dependencies
  and adversarial/prompt-injection behavior; obtain an independent security review.

**Exit gate:** crash/restart, duplicate/out-of-order events, provider outages,
partial completion and kill-switch exercises pass. No unresolved critical security
issues; reconciliation, restore and incident-response evidence is recorded.

## Phase 7 — Run a closed pilot

**Deliver:** a small invited cohort with low documented caps, selected cards and
merchants, transparent fees and direct support.

- Require approval for every funding and purchase; no unattended mandates.
- Complete required onboarding/consent, publish eligibility and support terms,
  and set transaction/aggregate limits and a daily exposure budget.
- Measure success and decline rates, unresolved outcomes, reconciliation lag,
  quote-to-final cost, manual intervention and support cost per completed purchase.
- Define numerical launch/stop thresholds before admitting users, with immediate
  suspension of new actions when accounting or authorization is uncertain.

**Exit gate:** agreed pilot metrics pass for an agreed observation window, every
movement is accounted for, and the owner authorizes wider availability. Neither
successful engineering tests nor provider onboarding alone authorizes launch.

## Phase 8 — Add bounded automation and subscriptions

**Deliver:** optional, explicit standing mandates after the manual pilot works.

- Add schedule-based refills first; balance-triggered refills only when an
  authorized reliable card/account balance feed exists.
- Bind mandates to beneficiary/card, merchant, amount, frequency, budget, expiry
  and revocation. Reapprove changes and exceptions.
- Add subscription enrollment, renewal notices, price-change approvals and
  cancellation verification; distinguish Bailey actions from merchant renewals.
- Explain kill-switch limits: it stops new agent actions, not already-settled
  transfers or every future merchant-initiated card charge.

**Exit gate:** revoked/expired mandates, concurrent jobs, retries, stale balances
and renewal changes cannot bypass limits. Unattended actions are described as
previously authorized, not freshly approved by biometrics each time.

## Phase 9 — Expand coverage deliberately

**Deliver:** additional card programs, assets/chains, merchants and eligible
channels, each with its own support matrix and repeatable certification checks.

- Recheck residency, issuing country/BIN, settlement currency, provider contracts,
  legal route, signing policy and unit economics for each expansion.
- Evaluate WhatsApp only after eligibility for this exact product is confirmed.
  Assess Photon/iMessage routing and consumer-service isolation separately.
- Review Telegram Mini App and subscription monetization rules before introducing
  either; do not assume the ordinary bot's policy position carries over.
- Add broader shopping and travel only with final-price, traveler-data, refund
  and cancellation controls and clear human escalation.

**Exit gate:** each new combination passes funding, spending, recovery and
operational checks before it is advertised as supported.

## First milestone and planning limits

The first milestone is **Phase 0 evidence plus the Phase 1 simulated demo**.
Do not build a universal live integration before selecting a supported card cohort.
Later phases are dependency-driven; a dependable launch date and total budget need
partner access, legal advice and quotes. Estimate implementation after the Phase 1
review, and update this roadmap when evidence changes.

For the initial pilot: one card program, one stablecoin/chain, a few merchants,
per-transaction approval and no card issuance. Merchant acceptance, perpetual saved
CVC, arbitrary-card balance access and unattended shopping are not assumed.

## Existing personal-assistant prototype

The [original personal-assistant request](PROJECT_REQUEST.md) is retained as
history and evidence of what the current code implements. The owner authorized
its Phase 2 on 2026-11-10. Its later phases remain historical planning records.
Backups and storage encryption were explicitly deferred for that private prototype.

| Phase | Work and exit gate | Status |
| --- | --- | --- |
| 1 | Native Hermes identity/memory, Nous Portal free tier, Photon owner access, voice, daily briefings, Linux supervision, encrypted backup and reboot validation | Local package ready; live acceptance pending |
| 2 | Gmail OAuth read/search/drafts with approval before send; Google Calendar with approval before mutations; persistent confirmed tasks/commitments/reminders; read-only GitHub and grounded research | In progress: personal tasks and read-only Gmail/Calendar deployed via Composio; owner confirmed calendar/task briefing from chat; operator-gated proposals and approved Gmail draft save verified; live send/calendar checks, task chat acceptance and GitHub/research remain |
| 3 | Shared document ingestion/retrieval, reading progress/highlights/notes and Bible study with licensed texts, clear interpretive distinctions and source-grounded references | Not started |
| 4 | Separate SQLite financial truth, migrations, auditable ledger/import originals/corrections/reconciliation, budgets/reports, subscriptions/renewals/prices | Not started; real payments disabled |
| 5 | Shopping comparisons/official checkout preparation, isolated authenticated transaction approval and idempotent payment service; simulations for expiry/change/decline/duplicates, security review, then separately authorized supported live payments | Not started; live execution disabled |

Future schema groups: profile/preferences, tasks/commitments/schedules/conversation
references; reading materials/progress/highlights/study plans/notes/reflections;
financial accounts/transactions/ledger/receipts/subscriptions/charges; purchases,
approvals, attempts and audit records. Use foreign keys, WAL, migrations, indexes
and transactional boundaries. Keep finance logically separate from general memory.
Do not introduce empty Phase 2–5 tables into Phase 1 as evidence of implementation.

Future skills: subscription-manager, personal-bookkeeper, shopping-assistant,
payment-approval, reading-companion, bible-study, commitment-tracker,
email-assistant, calendar-assistant, github-assistant, research-assistant and
personal-memory. Phase 1 installs only daily-briefing; native memory is reused.
Every future skill needs purpose, activation, tasks, integrations, tool permissions,
validation, errors, security restrictions, examples and acceptance criteria.

Browser follow-up: the owner identified Simular Box as a browser tool, not as
Bailey’s host. Evaluate its MCP integration in a later approved phase; it is not
installed or enabled in the restricted Phase 1 runtime.
