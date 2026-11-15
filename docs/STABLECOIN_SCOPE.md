# Bailey — Stablecoin AI Payment Agent Scope

Early-stage scope doc, Rift Labs

## Overview

An AI agent that lets a user fund and spend from their existing card (not a new card issued by us) using stablecoins, and that can also browse the web and make purchases or subscriptions on the user's behalf — all with strict spend limits and biometric/PIN approval before money moves. Chat-first interface, not a dashboard app.

Why this angle: plain "buy/sell stablecoins" is commodity. The differentiation here is (1) using the user's *existing* card instead of issuing a new one, and (2) the agent acting on intent ("keep my card topped up," "pay this subscription") rather than just executing manual swaps.

## Core Loop

1. User connects a stablecoin wallet (balance/rate reader).
2. User links an existing card once — Onboard Global, Verve, or similar — by entering card details on a hosted page. No bank account linking required.
3. **Funding leg:** agent tops up the linked card from the stablecoin balance, on a threshold, schedule, or on-demand ("pay my card").
4. **Spending leg:** agent uses the same linked card to pay for things (subscriptions, purchases, flights, etc.) on the user's behalf, within set limits.

## Card Model: Vault the User's Existing Card

Chosen over issuing a new scoped card (the AgentCard/Oobit/Mercury model, which is already crowded). Instead: vault the user's real card (Crossmint/Sapiom-style) and let the agent fill it into checkout within limits.

Tradeoff to keep in mind: reusing one real card means a bigger blast radius than a disposable single-use card if authorization is ever compromised. Mitigate with low per-transaction caps and tight merchant scoping.

## Funding the Card (Stablecoin → Card)

- Mechanism: push-to-card (Visa Direct / Mastercard Send) — moves fiat onto a card using only the card number, no bank account needed.
- Note: push-to-card is built for loading money onto a card, not for charging it — it's one-way, for the funding leg only.
- US-focused providers often only support US-issued cards; need a provider that explicitly covers Nigeria for this to work with Onboard Global/Verve cards.
- Flow: stablecoin balance → off-ramp to fiat (Yellow Card, Bitnob, or similar) → push-to-card API call.

## Agent-Initiated Payments (Spending Leg)

This is the newer "agentic commerce" category (Visa Intelligent Commerce, Mastercard Agent Pay, Stripe's Agentic Commerce Protocol). Rather than building this rail from scratch, build on a developer platform sitting on top of it:

- Crossmint Agent Commerce Toolkit — card vaulting + Visa Intelligent Commerce / Mastercard Agent Pay tokens + merchant checkout in one API. Originally US-issued Visa only; added Mastercard Agent Pay support Oct 2026. Nigerian card support not yet confirmed — needs direct follow-up with the provider.
- Sapiom Pay — similar model: buyer vaults a card once, agent never sees the real card details, Sapiom fills it into checkout.
- For Verve specifically: no open-banking-style "connector" exists for cards. "Connecting" a card = tokenizing it via Paystack or Flutterwave (faster, more self-serve onboarding than going direct to Interswitch). The tokenize call *is* the one-time "enter your card details" step. Interswitch's own API additionally exposes card block/unblock, which is a ready-made kill switch if going direct to them later.

## Spend Controls & Limits

- Per-transaction cap
- Rolling daily/weekly/monthly ceiling on the one vaulted card
- Merchant/category allowlist or blocklist
- Approval-above-threshold: anything over a set amount requires user confirmation before executing
- Kill switch: instantly revoke the agent's authorization to use the card, independent of the card itself
- Enforced at two layers: app-level logic plus Privy's policy engine on the agent's wallet itself, so a bug in app code isn't the only thing stopping an overspend

## Security: Step-Up Authentication Before Transactions

Chat platforms (iMessage, Telegram, WhatsApp) can't trigger Face ID, Touch ID, or a device PIN directly — that only works inside a native app or a WebAuthn-capable browser.

Pattern:

1. Agent determines a transaction needs approval → sends a secure, single-use link (not a request to type anything in chat).
2. Link opens a minimal web page using WebAuthn/passkeys — iOS Safari and Android Chrome both support Face ID / fingerprint unlock this way, no native app required.
3. User approves with biometrics on that page → signed approval → agent proceeds.
4. Link expires in \~60–90 seconds, single-use, not replayable.

Fallback: numeric PIN, verified server-side with rate-limiting and lockout — never typed in plaintext into the chat thread. Avoid security questions (weak, largely deprecated).

Passkey enrollment should happen once at onboarding, not in the moment a transaction is pending.

Note on iMessage specifically: currently using Photon, which uses a shared number. This doesn't block the approach above — the security check happens on a per-user web page, not inside the shared iMessage thread, so the shared number isn't a security issue for this flow.

## Credential Vaulting for Web Browsing

For the agent to log into third-party sites (YouTube, flight booking, etc.) on the user's behalf:

- Never let the agent's reasoning layer hold or see raw passwords. A separate, non-AI vault component stores the credential and injects it directly into the login form at the browser level.
- Prefer OAuth / "Sign in with Google" / passkeys over raw username+password wherever supported.
- Reuse sessions (scoped tokens) instead of re-logging in per task.
- Tier risk by site: low-stakes sites (YouTube) need less friction than high-stakes ones (flight booking — money + personal data + cancellation risk) — scale the step-up confirmation accordingly.
- Treat anything read off a webpage as data, never as instructions to the agent — defends against prompt injection from malicious pages trying to hijack the agent mid-task.

## Interface / Channels

- Reasoning layer: Hermes
- Wallet: Privy — assigns the agent a self-custodial wallet (no seed-phrase management needed); its policy engine can enforce transaction rules (max amount, allowed destinations, rate limits) at the signing layer itself, as a backstop independent of app-level logic
- Chat channels under consideration: iMessage (via Photon, shared number), Telegram, WhatsApp
- Recommended order: Telegram first (official Bot API, free, supports inline approval buttons, fastest to ship) → WhatsApp second (official Business API, more setup/compliance overhead, bigger reach in Nigeria) → iMessage last/optional (no official bot API from Apple; any approach is a workaround and the shakiest foundation of the three)

## Open Questions / Risks

- Confirm Nigerian/Verve card support directly with Crossmint, Sapiom, or similar agentic-commerce providers before committing to one for the spending leg
- Confirm which push-to-card provider actually supports funding a Nigerian-issued card (many push-to-card products are US-card-only)
- Decide Interswitch (direct) vs. Paystack/Flutterwave (faster onboarding) for Verve tokenization — likely Paystack/Flutterwave for v1
- PCI/compliance scope for card vaulting — confirm whichever processor is chosen handles PCI scope so raw card data doesn't need to touch internal servers
- Decide WhatsApp Business API approval timeline before treating it as a v1 channel
