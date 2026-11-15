> Current work: [iMessage / Base Sepolia tester prototype](TESTER_PROTOTYPE.md)
> adds real passkey reviews and an isolated simulated ledger. The earlier terminal
> and agent-preview increments below are retained as development history.

# Nigeria / Base / Paycrest prototype

The owner selected Nigeria, Paycrest (KYB completed) and Base, excluding Verve.
This increment provides an interactive **terminal** prototype and public read-only
Paycrest integration. The same prototype is now integrated as the bounded `bailey_payments` Hermes tool.

## Inside the agent

The reviewed Phase 2 profile exposes `bailey_payments` in owner-only iMessage,
Slack and CLI sessions; scheduled jobs have no access. Try:

- “What payment features do you have?”
- “Get an indicative Paycrest rate for 10 USDC on Base to NGN.”
- “Prepare a simulated funding proposal for 10 USDC on Base.”
- “Show my payment simulation proposals.”
- “Cancel simulation proposal <id>.”

A fresh `/new` chat may be needed to discard previous setup instructions. Agent
proposals use the private Hermes home's `bailey-payment-prototype.db`, separate
from the terminal demo database. The tool can read public rates/institutions and
prepare/list/inspect/cancel simulated proposals. It cannot approve or execute them.
A chat “yes” never moves funds. End-to-end owner chat acceptance remains to be checked.

Onboard is a payments app, not a required provider integration. Existing cards may
be funded with stablecoins or their associated bank accounts, through Bailey when
supported or through the card app. Paycrest bank payout alone does not establish
that any particular card has been loaded. Real beneficiary onboarding will use a
private authenticated flow, not account numbers pasted into chat.

## Try the terminal prototype

```sh
python3 -m bailey.payments.prototype chat
```

Then enter `fund 10 USDC` (or USDT), review the simulation preview, and enter
`approve <id>` using the displayed ID. `orders` shows persisted local statuses;
`exit` quits. Optional rehearsal outcomes: `approve <id> pending`, `unknown`, or
`refunded`. Unresolved pending/unknown orders block additional simulated execution.
There is no reconciliation UI yet; use a separate `--db` file for independent tests.
A successful simulated bank payout does not establish a card balance.

```sh
python3 -m bailey.payments.prototype demo
python3 -m bailey.payments.prototype rate 10 --token USDC
python3 -m bailey.payments.prototype institutions
python3 -m bailey.payments.prototype tokens
```

The last three commands make **public GET requests** to Paycrest; no credentials
are needed. Rate output is indicative, excludes final fee guarantees and cannot
be approved/executed. It is kept separate from the fictional simulation rate.
USDC is a provisional default, not a production asset decision.

Local state defaults to ignored `local/payments/prototype.db`, mode 0600. Override
with `--db <path>` before the command. It contains synthetic beneficiaries only.
The prototype has no API-key input, external order-creation method or wallet signer.
Do not enter real account, card or identity data into the terminal rehearsal.

## What is implemented

- Base-only, NGN-only payload builder matching Paycrest v2 off-ramp fields, with
  amount/asset/account/address validation; payloads are never sent externally.
- Public rate/institution/token adapter with timeouts, bounded responses,
  redirect rejection and errors that do not print provider response bodies.
- Local persistent proposals, immutable previews, 90-second expiry, atomic
  simulated completion and idempotent repeated approvals across restarts.
- Chat-style commands and separate pending/unknown/refunded/settled outcomes.

The local approval is **not WebAuthn**. It has no consumer authentication, financial
ledger, real reconciliation, card vault or merchant checkout. Agent tools now
expose the bounded preview workflow through existing messaging adapters.
The fixture fee/rate are arbitrary and clearly marked. The 100-token prototype cap
is not a production spending policy. Do not expose this CLI as a public service.

## Next implementation slice

1. Verify the new proposal tool end to end in the owner’s existing agent chat.
2. Add consumer passkeys and the isolated payment executor before live signing.
3. Privately configure Paycrest sender credentials and validate account capabilities.
4. Implement approved order creation, verify returned deposit instructions/final
   amount/fees/expiry, then bind a separate transfer approval to those exact details.
5. Add Base wallet signing, authenticated status reconciliation/webhooks and refund
   handling. Mainnet testing needs a reviewed, specifically approved bounded transfer.
6. Select an eligible existing card and commerce provider for shopping; confirm how
   an NGN bank payout relates to that card before claiming end-to-end card funding.

Paycrest documents mainnet-only testing, so local fixtures are not a Paycrest sandbox.
See the [official integration guide](https://docs.paycrest.io/implementation-guides/sender-api-integration)
and the [decision register](PHASE0_DECISIONS.md).

## Earlier generic journey fixture

The earlier generic simulator below remains an offline reference; it is not the
Paycrest integration or evidence of card funding.

# Original offline journey demo

Started 15 November 2026. Status: **local simulator implemented; Phase 1 incomplete**.

Run from the repository root, using Python's standard library:

```sh
python3 -m bailey.payment_demo --scenario success
python3 -m bailey.payment_demo --scenario purchase-declined
python3 -m bailey.payment_demo --scenario unknown
python3 -m unittest discover -s tests -p test_payment_demo.py -v
```

Scenarios: `success`, `declined`, `delayed`, `unknown`, `purchase-declined`,
`changed`, `expired`. Output is JSON with a chat-style transcript, separate funding
and purchase outcomes, synthetic receipts and simulated card balance.

The fixture starts with a zero card balance. Funding credits 50.00 `SIM_FIAT`,
with a separate 1.00 synthetic conversion fee and a clearly fictional 1:1 rate.
A successful 20.00 purchase leaves 30.00 on the simulated card. A failed or blocked
purchase leaves the credited 50.00 in place; funding is not silently undone.
Pending/unknown funding does not credit the card or trigger a purchase.

The simulator binds an in-memory approval ticket to an immutable proposal and
checks expiry, per-action cap, synthetic card/merchant identity and balance.
Repeated execution returns the original result, including uncertain results,
without another provider call. Unknown/pending outcomes block additional actions.
These checks demonstrate desired workflow behavior; they are not production
payment controls or a security proof.

## Explicit boundaries

- No network, providers, signing keys, real card data, wallet or funds.
- Synthetic assets and receipts only; no current rates or coverage claims.
- Approval is an automatic **simulated operator event**, not user consent or WebAuthn.
- Single process, single fixture user, no persistent ledger, concurrent budget
  reservations, reconciliation worker or recovery service. State is lost on exit.
- No live chat adapter or free-form intent parsing. The transcript is a CLI preview.
- No retries/resolution implementation for pending or unknown outcomes.

## Remaining Phase 1 acceptance

- Owner reviews the simulated journey and selects initial pilot intents.
- Define provider interfaces against the selected route after Phase 0 evidence.
- Integrate a development-only chat adapter and per-user routing without exposing
  simulation tools as live payment tools in the existing assistant.
- Add explicit human-handoff/support screens and scenario-driven chat acceptance.
- Freeze the first pilot use cases before building Phase 2 payment authentication.

Phase 0 evidence and decisions are tracked in [the register](PHASE0_DECISIONS.md).
The existing assistant runtime and its messaging channels have not been changed.


## Deployment verification — 15 November 2026

Activated on the existing Bailey gateway. All 80 repository tests passed locally
and on the box; native Hermes plugin validation, account write-contract checks
and strict runtime policy verification passed. Photon/iMessage and Slack both
reported connected after restart. New chat-tool owner acceptance is still pending.
Live payment execution remains disabled. During deployment an existing rollout
runner selected upstream tests and configuration required restoration from the
retained reviewed copy; activation also required adding the new tool to the strict
runtime allowlist. The gateway was temporarily unavailable and has been restored.
