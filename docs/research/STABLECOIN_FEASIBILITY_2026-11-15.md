# Bailey stablecoin payment agent: feasibility assessment

Research date: **15 November 2026**, Africa/Lagos. Prepared for Rift Labs.

The owner supplied [a new product scope](../STABLECOIN_SCOPE.md). It supersedes the
personal-assistant roadmap as the intended product direction. This assessment
checks its assumptions; the scope's vendor claims are not treated as established
capabilities. Research used public provider documentation and regulator publications.
No providers were contacted, production integrations tested, or payment capabilities
activated for this assessment. Unconfirmed support is distinguished from a documented
absence of support.

## Verdict

**Proceed with a limited feasibility pilot, subject to regulatory and provider
confirmation. Do not commit to the full universal-card proposition yet.**

The chat interface, passkey approval page, workflow engine and controlled wallet
operations are buildable. Existing-card agent checkout has credible providers.
Nigeria-specific funding also has a documented candidate. The unresolved issue is
whether the **same selected card program** supports funding, merchant spending,
required authentication and any balance data Bailey needs, under an approved
commercial and regulatory arrangement.

There are two connected products here: stablecoin-to-fiat/card funding and delegated
merchant checkout. Proving either one does not prove their combined flow.

| Requirement | Assessment | Evidence or missing proof |
| --- | --- | --- |
| Chat plus external passkey approval | Feasible | Standard WebAuthn; engineering and identity binding required |
| Stablecoin wallet with restricted agent authority | Feasible for a selected configuration | Privy supports wallet policies; ownership/delegation and chain coverage must be selected explicitly |
| Fund a Nigerian Verve card using card details | Documented candidate, production unproven | Interswitch documents Nigeria/NGN/Verve push-to-card |
| Fund any Nigerian Visa/Mastercard or existing Onboard card | Unconfirmed | Need issuer/BIN, card type, currency and payout-provider confirmation |
| Spend from an existing card at selected merchants | Credible, card-dependent | Crossmint and Sapiom have relevant products; Nigerian/Verve support is not established by their general marketing |
| Use a Paystack/Flutterwave token at arbitrary external checkouts | Not established by the documented token products | Their documented recurring-charge APIs process customer payments through those gateways |
| Automatically refill below a card-balance threshold | Conditional | Requires an authorized issuer/account balance feed; tokenization alone supplies no such feed |
| Independent strict spending control across wallet and card | Requires additional design | Wallet signing controls do not govern subsequent fiat card charges |
| Unattended purchases everywhere, including flights/subscriptions | Unsuitable as a v1 promise | Merchant restrictions, authentication, changing totals and order confirmation need tested flows and human handoff |

## 1. Funding: a stronger Verve lead, with important boundaries

Interswitch explicitly lists **Nigeria / NGN / Verve** for `PUSH_TO_CARD`. Its
example uses PAN and expiry, and describes crediting the customer's underlying
account. This is a concrete lead for the funding leg, not evidence of coverage for
Onboard's USD card or every Nigerian issuer. [Interswitch payout channels](https://docs.interswitchgroup.com/docs/payout-channels).

Its payout service uses a **prefunded wallet**, recipient lookup and asynchronous
processing. Settlement into that wallet must be arranged with the off-ramp; the
API is not itself a stablecoin conversion service. A submitted payout is not a
confirmed credit. [Interswitch payouts](https://docs.interswitchgroup.com/docs/payouts).

For Visa cards, Visa Direct documents eligible-card and market restrictions;
card-network branding alone does not establish eligibility. Verve should be
evaluated through its own supported route, rather than assumed to be covered by
Visa Direct or Mastercard Send. [Visa Direct documentation](https://developer.visa.com/docs/visa_direct).

Yellow Card's published Nigeria channel table lists bank transfer. Bitnob's
published card-funding feature loads virtual cards created through Bitnob. Neither
page proves that it can load an arbitrary existing external card. Both remain
commercial investigation candidates, not verified end-to-end solutions.
[Yellow Card channels](https://docs.yellowcard.engineering/v1.0.24/docs/channels-api),
[Bitnob card funding](https://www.bitnob.dev/docs/card-issuing/card-funding).

Onboard advertises consumer card funding with cash/stablecoins and business API
access. I did not establish an externally accessible API for Bailey to fund a user's
existing consumer Onboard card or read its balance. Ask about an issuer-approved
integration before adding an unnecessary stablecoin → NGN → USD conversion route.
The user's country and the card's issuing country must be assessed separately.
[Onboard's developer-supplied app listing](https://play.google.com/store/apps/details?id=com.onboard.wallet),
[Onboard business](https://www.onboard.xyz/).

**An account behind the card is still involved.** Avoiding user bank-account linking
can be achievable; it does not remove banking, liquidity or settlement dependencies.
A debit card does not necessarily have a separate balance that Bailey can monitor.

## 2. Spending: choose an agent-commerce provider, not a collections-token shortcut

Crossmint's October 8 announcement confirms an existing-card toolkit combining a
vault, network credentials and checkout. Its registration API distinguishes enabled,
pending and failed rails, and documents an encrypted-card fallback when network
credentials are unavailable. Generic “any card” wording is not a verified Nigerian
Verve or issuer/BIN support commitment.
[Crossmint announcement](https://www.crossmint.com/announcement/agent-commerce-toolkit-launch),
[card registration](https://docs.crossmint.com/agents/payment-methods/cards/register-card.md).

Sapiom documents hosted card collection and a controlled browser handoff. Its docs
also identify a significant trust distinction: for ordinary browser checkout, the
agent supplies the items and total; Sapiom does not independently verify them, and
merchant order confirmation must be checked separately. This makes accurate checkout
verification part of Bailey's job, even with a vault provider.
[Sapiom vault](https://www.sapiom.ai/products/card-vault/),
[Sapiom transaction flow](https://docs.sapiom.ai/how-it-works).

Paystack authorizations and Flutterwave recurring tokens are documented mechanisms
for collecting payments from a customer through the processor. That is different
from handing an existing card to an unrelated merchant's checkout. I found no
basis to treat either token as a portable, universal spending credential. Charging
the customer as Bailey and separately paying a merchant would be a different
business/payment model requiring explicit processor approval.
[Paystack recurring charges](https://paystack.com/docs/payments/recurring-charges/),
[Flutterwave tokenization](https://developer.flutterwave.com/docs/tokenization).

Stripe's shared payment tokens are scoped credentials involving participating
sellers. Its current agent documentation lists supported countries without Nigeria.
The existence of ACP does not establish Nigerian consumer/card availability or
universal merchant acceptance.
[Stripe shared payment tokens](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md?agent-seller=agent).

**A saved-card token also does not automatically work with a second provider's
funding API.** The spending vault may return an opaque reference while Interswitch
expects PAN and expiry. A provider-approved, PCI-assessed handoff between those
systems is an explicit integration requirement. “Link once” is an experience goal,
not proof of token portability.

## 3. Wallet controls are useful, but do not cover the whole purchase

Privy supports wallet policies and configurable ownership/delegation. Connecting
an existing wallet for balance reading does not itself give the agent authority
to transfer from it or attach Privy signing policies to it. Choose between
user-signed external-wallet transactions and a supported wallet/delegation setup;
do not call every configuration self-custodial without examining who can sign,
change policies and recover access.
[Privy policies](https://docs.privy.io/controls/policies/overview.md),
[Privy user wallets](https://www.privy.io/user-wallets).

Privy's stateful-policy docs list specific Ethereum RPC methods and warn that
concurrent requests can pass before totals are recorded. Treat these caps as a
backstop, not a strict global budget guarantee. Do not assume identical rolling
limits exist for Solana, Tron or every signing method.
[Privy stateful policies](https://docs.privy.io/controls/policies/stateful-policies).

Once fiat is credited to the linked card/account, wallet rules cannot stop that
card from being charged. Bailey needs transactional budget reservations and card
provider restrictions as well. Category controls need trustworthy merchant/category
data; a shopping-page URL alone is not an acquiring-network merchant identity.

Model the funding allowance and purchase allowance separately. Reserve both without
misreporting one purchase as twice the spend. Reconcile stablecoin units, fiat
amounts, FX fees and unsettled authorizations using an independent financial ledger.

A kill switch should stop new Bailey signing, payouts, credential releases and
checkout attempts. It cannot promise to undo already-submitted transfers, cancel
confirmed orders, stop all merchant-initiated renewals or freeze an arbitrary
user-owned card. Interswitch Card 360 is a card-management product; its block
endpoint does not by itself grant Bailey authority over every issuer's card.
[Interswitch Card 360](https://docs.interswitchgroup.com/docs/overview-8).

## 4. Approval and browser flow: feasible with a narrower promise

WebAuthn supports the proposed browser approval step. Require user verification,
check challenge/origin/RP binding, and bind approval server-side to an immutable
transaction: user, merchant, card reference, amount/currency, total fees, quote,
items, expiry and nonce. Consume it atomically at execution. A passkey verifies
use of a credential; verification can use a biometric or device PIN, so avoid
promising biometric-only authentication.
[WebAuthn specification](https://www.w3.org/TR/webauthn-3/).

A 60–90-second approval link is an application choice, not a guarantee that a
merchant session or FX quote remains valid that long. Changed totals or expired
quotes require renewed consent. Links must not be consumed by chat previews or
security scanners. Possession of a forwarded link must not grant approval.
Passkey recovery and re-enrollment need their own protection.

The scope contains a product choice: **approval before every movement** versus
**unattended action under a previously approved mandate**. Use approval for every
funding/payment in v1. A later standing mandate must define beneficiaries, merchants,
maximum amounts, frequency, lifetime and revocation. It cannot be described as
fresh biometric approval for each unattended transaction.

Use provider-hosted collection. PCI SSC prohibits retaining verification codes
for future purchases, including in service-provider vaults. Consequently a user
may need to re-enter CVC, complete issuer 3DS/OTP, or take over a checkout despite
having saved their card. Bailey's passkey approval does not replace bank-required
authentication. Have an acquirer/QSA assess the actual data flow and provider
responsibilities; outsourcing does not automatically settle Bailey's PCI scope.
[PCI SSC verification-code FAQ](https://www.pcisecuritystandards.org/faqs/1574/),
[PCI SSC third-party assurance guidance](https://listings.pcisecuritystandards.org/documents/ThirdPartySecurityAssurance_March2016_FINAL.pdf?agreement=true).

A separate vault is helpful, but generic DOM access/screenshots can expose injected
credentials to an agent. Prefer a provider-controlled payment handoff returning
status and receipts. Merchant OAuth or session support must actually exist; “Sign
in with Google” on Bailey is not blanket access to the user's third-party accounts.
Encrypted browser sessions are credentials too. Treat webpage text as untrusted,
restrict tool execution and provide a human handoff for CAPTCHAs and authentication.

Do not start with flights: changing inventory, traveler identity, fare conditions,
refund rules and cancellation consequences make them an expensive first test.
Subscriptions additionally need renewal consent and cancellation verification.

## 5. Nigeria launch: regulatory gate changed this month

CBN's new **Non-Security Virtual Assets regulations took effect November 5, 2026**.
They cover payment, conversion, wallet and intermediary activities directed at
Nigeria. Sections 6.5 and 11 address foreign-currency stablecoin market access and
approvals; a foreign provider licence is not a blanket substitute. Sections 11.10.17
onward describe a limited recognised-foreign-stablecoin wholesale route. Do not
assume existing USDC/USDT retail flows are automatically permitted.
[Official CBN circular and regulations](https://www.cbn.gov.ng/Out/2026/CCD/REGULATIONS%20FOR%20THE%20OPERATIONS%20OF%20NON-SECURITY%20VIRTUAL%20ASSETS%20IN%20NIGERIA.pdf).

**Launch recommendation:** obtain Nigerian counsel's written activity/token/corridor
assessment and provider confirmation of the permitted partner arrangement before
accepting customer funds. An API contract alone does not establish Bailey's status.
This assessment is not a legal determination of the licences Rift Labs needs.

Separately plan privacy/consent and international data transfers for chat, wallets,
KYC, browser sessions and merchant information under Nigeria's data-protection
framework. [NDPC implementation guidance](https://ndpc.gov.ng/wp-content/uploads/2025/03/NDP-ACT-GAID-2025-MARCH-20TH.pdf).

## 6. Channels: Telegram is practical, WhatsApp is not an automatic second step

| Channel | Assessment |
| --- | --- |
| Ordinary Telegram bot plus independent approval website | Strong pilot candidate. Telegram explicitly exempts regular bots without a Mini App component from its Mini App blockchain rules. |
| Telegram Mini App using arbitrary chains | Requires a separate policy design; TON and wallet-connection restrictions apply. Do not assume an embedded external page avoids them. |
| WhatsApp Business | Material policy uncertainty: virtual currency is a restricted category. Get eligibility confirmation for the precise product; routine business verification is insufficient. |
| Current Photon/iMessage integration | Useful for the existing private prototype. Passkeys can authenticate approvals independently, but shared routing, identity isolation and messaging-provider availability still matter for a consumer service. |

[Telegram blockchain guidelines](https://core.telegram.org/bots/blockchain-guidelines),
[WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/).

Selling Bailey's own digital service inside Telegram also raises Telegram Stars
requirements. Separate that monetization question from paying an external merchant
on a user's behalf; do not assume external links exempt the service.
[Telegram digital-goods payments](https://core.telegram.org/bots/payments-stars).

Recommendation: use an ordinary bot and separately hosted approval site for a
pilot, validate the actual implementation against platform rules, and keep channel
identity distinct from payment authorization. Do not move the current assistant's
channels as part of a research task.

## 7. Recommended architecture and reuse

```mermaid
flowchart TD
    Chat[Chat channel] --> Identity[User identity and session routing]
    Identity --> Hermes[Hermes intent and shopping workflow]
    Hermes --> Intent[Immutable proposed transaction]
    Intent --> Gate[Deterministic policy and budget reservation]
    Gate --> Approval[External approval page and passkey verification]
    Approval --> Executor[Separate payment executor]
    Executor --> Wallet[Restricted wallet signer]
    Wallet --> Offramp[Approved conversion and settlement partner]
    Offramp --> Payout[Eligible card payout or issuer integration]
    Executor --> Commerce[Vault and merchant checkout provider]
    Payout --> Ledger[Financial ledger and reconciliation]
    Commerce --> Ledger
    Ledger --> Result[Verified payment and order status]
    Result --> Chat
```

The model proposes actions; it should not hold wallet root credentials, payment
provider master keys or arbitrary credential-release rights. The executor validates
authority again, including current limits, quote, expiry and mandate revocation.
Tenant isolation must span chat identity, passkeys, wallets, vault IDs, browser
profiles, provider credentials and ledger records.

The current Bailey repository contributes Hermes integration, chat/voice plumbing,
restricted tool catalogues and a tested proposal/approval pattern. The existing
Gmail approval CLI is **not** a payment authorization service: it shares the service
user and data store trust boundary, uses an operator confirmation code, and has no
consumer passkeys, wallet policies or financial accounting. Reuse ideas, not its
security boundary as-is.

New work includes financial ledger/reconciliation, wallet ownership and delegates,
KYC/partner integration, hosted card linking, passkeys/recovery, checkout verification,
refund handling, user isolation and operational monitoring. The paused free VM is
suitable for development, not an assumed production dependency for time-sensitive
money movement and webhooks.

Funding and shopping are not atomic. A successful off-ramp can be followed by a
failed payout; a funded card can be followed by a failed checkout. Funds may remain
in a settlement wallet or card account. Define recovery paths and support ownership.
A merchant refund commonly returns through the card leg; restoring the original
stablecoin balance and exchange rate is a separate operation, not an automatic undo.

## 8. Proposed pilot and decision gates

Keep the existing-card requirement. Do not replace it with card issuance and call
that the same product.

1. **Commercial/legal proof:** select the target user residency, issuer/BIN, card
   network/type, card currency, stablecoin/chain and first merchant. Obtain written
   support for the whole flow and a permitted launch model.
2. **Funding proof:** demonstrate quote → approved conversion → prefunded settlement
   → eligible card credit → reconciliation. Test delayed, rejected and reversed payouts.
   An issuer-approved direct funding API may be better for an existing Onboard card.
3. **Spending proof:** demonstrate hosted vault → exact cart → passkey approval →
   bounded payment → merchant order receipt on a few allowlisted sites. Test changed
   prices, CVC/3DS, duplicate callbacks and unknown outcomes.
4. **Combined pilot:** run a small closed cohort with per-transaction approval, low
   limits, support and receipts. Keep funding status separate from purchase status.
5. **Later:** balance-triggered refills only with an authorized balance feed;
   standing mandates, renewals, additional card programs, and travel after evidence.

A demo can be built before production access. Production scheduling depends on
partner onboarding and the legal/corridor decision, so a confident launch date or
fixed budget would currently be speculative.

## 9. Provider questions that decide whether to build

| Party | Concrete questions |
| --- | --- |
| Interswitch | Which Nigerian Verve issuers/BINs/card types can receive these payouts? What is required for KYB, crypto-originated settlement, prefunding, beneficiary lookup, limits, fees, reversals and finality? Can an approved vault forward PAN/expiry directly without Bailey receiving them? |
| Crossmint | Confirm Nigerian residents separately from issuer-country eligibility. Which exact Onboard and Nigerian Visa/Mastercard/Verve BINs work, through which rail? Which controls survive fallback? How are CVC, 3DS, recurring charges and approved merchant totals handled? Can the vault support the separate funding destination? |
| Sapiom | Confirm supported countries/networks/BINs and production access. How are browser-supplied totals verified? Which limits are independently enforced? What are the CVC, 3DS, recovery, settlement and webhook guarantees? |
| Onboard | Is there a partner API for an existing consumer's card funding and balance, with delegated consent? Which issuer/currency/card program applies? Are third-party OCTs accepted? Can current stablecoin rails be used directly? |
| Off-ramp partner | Confirm current activity/token/corridor permissions, asset/chain support, beneficiary requirements, settlement into the payout provider's wallet, exact fees/rates, failed-transfer handling and liability. |
| Privy | Confirm custody/ownership/delegate model, exact chain/RPC controls, token amount interpretation, recovery/export permissions and how policy changes are authorized. |

Support should be confirmed in writing and then tested on the selected program.
A public API, a sandbox success, a user's Nigerian residency and a Visa logo are
four different pieces of evidence.

## 10. Economics and differentiation

Existing-card access is already offered by infrastructure providers; it is not by
itself a defensible differentiator. A stronger position is reliable, authorized
Nigeria-specific funding and spending, with transparent conversion costs, useful
intent handling and trustworthy recovery when one leg fails.

Crossmint currently publishes 1,000 monthly checkouts free, then USD 0.05 per
checkout, including started attempts that become blocked/failed; it also lists
saved-card limits and pricing. Those are only checkout/vault components, not an
all-in cost for this product. [Crossmint current FAQ](https://docs.crossmint.com/agents/checkouts/common-questions).

Model the total cost as chain/gas + conversion spread/fee + payout fee + checkout
attempts + authentication/infrastructure + support/fraud/reconciliation overhead.
Get written quotes and minimum-volume/prefund requirements. Small subscription
purchases can become uneconomic even if the LLM and checkout API are inexpensive.

**Recommended commitment:** fund a short evidence-gathering prototype and partner
validation exercise, not a broad promise to fund and spend from every existing
card. Expand only when the same card cohort passes both legs and the operating
model is cleared.
