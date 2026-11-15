# Phase 0 decision and evidence register

Started 15 November 2026. Status: **in progress; no live route approved**.
This register organizes the [existing research](../research/STABLECOIN_FEASIBILITY_2026-11-15.md);
Owner decisions below supersede the original investigation shortlist. KYB completion
is owner-reported; API permissions have not yet been tested. No legal determination is recorded.

## Working pilot hypothesis

**Confirmed by the owner:** Nigeria only; Paycrest for funding/off-ramp; Paycrest
KYB already completed; Base only; Verve excluded for now.

Prototype increment: Base stablecoin → Paycrest → NGN bank payout. USDC is the
provisional demo default, with USDT also selectable; the owner has not selected a
single production token. Existing-card shopping remains a separate later integration.
Owner clarification: Onboard is a payments app, not required Bailey infrastructure.
Cards may be funded using stablecoins or associated bank accounts through a
supported Bailey route or in the card app; issuer acceptance still needs checking.
Paycrest's documented bank payout is not evidence of direct funding of a USD or
other existing card. No card issuer or commerce provider has been selected.

| Decision | Current position | Evidence needed to close |
| --- | --- | --- |
| Target market | Nigeria only, owner confirmed | Counsel confirms activity/corridor model |
| Existing card | Verve excluded; other existing-card program undecided | Exact issuer/BIN cohort, issuing country, type, currency and owner-authorized test card collected through hosted path |
| Funding | Paycrest selected; KYB completed per owner; first build uses NGN bank payout | Account capability check, supported bank destination, order/deposit/settlement and refund evidence; separate route if card funding is retained |
| Conversion | Paycrest selected | Token/corridor configuration, final fees, settlement/refund handling and liability |
| Spending | Compare Crossmint and Sapiom | Same card cohort supported, merchant coverage, authentication, enforceable controls and receipts |
| Card data handoff | Unresolved | Approved vault-to-funding integration without model/server exposure to PAN/CVC |
| Asset/chain | Base confirmed; USDC provisional demo default, USDT selectable | Production token decision, signer support, token contract metadata and finality |
| Wallet authority | Privy selected for the prototype; Circle deferred | Explicit backend owner key, Base Sepolia restrictions, passkey execution integration, recovery and custody assessment; see [setup](PRIVY_SETUP.md) |
| Channel | iMessage first, owner-only; Slack personal-assistant fallback; Telegram later | Payment-only routing and identity isolation before additional testers |
| Pricing | Unknown | Written all-in quotes, prefunding/minimum volumes, failure costs and viable purchase size |
| Compliance and data | Not approved | Nigerian counsel assessment, KYC/AML/sanctions responsibilities, PCI assessment, privacy/data map |

## Provider outreach pack — prepared, not sent

Ask each provider to answer for the named cohort, not just “Nigeria supported.”
Record respondent, date, contractual scope, docs/version and unresolved caveats.

1. **Paycrest:** confirm Base token configuration and NGN destination availability
   on the KYB-approved sender account; fees, account verification, deposit expiry,
   reference deduplication, webhook security, settlement and refund behavior.
2. **Onboard:** delegated partner API for an existing consumer card's funding and
   balance; issuer/currency restrictions; supported inbound credits; direct
   stablecoin route; user consent, fees and integration availability.
3. **Crossmint/Sapiom:** eligible resident and issuing countries/networks/BINs;
   production onboarding; hosted card collection; separate funding compatibility;
   CVC/3DS; exact-total verification; fallback controls; order receipts; refunds;
   merchant/session restrictions; pricing and incident liability.
4. **Paycrest operational terms:** current activity/token/corridor permissions; ability to
   settle to the selected payout provider; beneficiary ownership; quote expiry;
   minimums/spreads/gas; failed conversion/settlement and return-of-funds process.
5. **Wallet provider:** exact chain/RPC controls; owner/delegate/policy authority;
   concurrent requests; recovery/export; gas and signing failure behavior.
6. **Counsel/PCI adviser:** map every party's role, custody, fiat flow, card data
   flow, customer disclosures and retention; identify required approvals and launch
   conditions. Public docs do not replace this assessment.

No outreach, account creation, credentials or real financial details are required
for the offline demo. Provider contact and legal advice remain external dependencies.

## Evidence collected in this increment

- Public Paycrest v2 rate request for Base USDC → NGN succeeded using the new
  adapter. This proves public quote access, not authenticated sender access.
- Current docs describe bank-account payouts and mainnet-only order testing.
  We have not created any external order or transferred stablecoins.
- Local simulated proposals persist in SQLite; simulated approvals expire and
  cannot trigger duplicate dispatch. These are not passkey payment approvals.

Sources: [Paycrest integration guide](https://docs.paycrest.io/implementation-guides/sender-api-integration),
[public rates](https://docs.paycrest.io/api-reference/general/get-token-rate),
[NGN institutions](https://docs.paycrest.io/api-reference/general/list-supported-institutions).

## Go/no-go record

Before live work, attach evidence for: same-card funding and spending; permitted
operating arrangement; secure data handoff; wallet authority; acceptable unit costs;
recovery ownership. Record approver/date and selected providers here. Until then,
**GO for simulation only; NOT CLEARED for live money or customer onboarding**.
