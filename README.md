# Bailey

## Assumptions

Recorded where the brief left room; each is a decision, not a finding.

- The buy tool is TypeScript in its own `commerce/` package; Bailey stays Python and
  reaches it over the public HTTP API, exactly as an outside developer would.
- The browser runs on local Playwright only. Browserbase is not used: the owner
  asked for Playwright instead, so one provider sits behind a small interface and a
  second can be added later without changing a merchant adapter.
- A fresh browser context per run is the isolation unit. A true per-run container
  needs a container runtime this host does not have, so isolation here is
  process-level and the README says so.
- The card vault is Sapiom behind a flag, off by default. Agentcard's newer
  Purchase API issues one-time Visa credentials, but it is USD-denominated, needs
  KYC and hands the card number to the caller; Nigerian-issued cards and Verve are
  not listed. Neither provider lists Verve, so Verve stays excluded. See the
  [comparison](docs/commerce/AGENTCARD_COMPARISON.md).
- Jumia is handoff-first. Its terms forbid automated collection, so browser mode is
  built but gated behind written clearance and is exercised only against our own
  fixture store.
- No user accounts and no address book: quotes take coordinates or the address
  itself every time. `user_ref` is stored only as a salted hash.
- The developer API key is the trust boundary for the raw HTTP and SDK routes: a
  server-side caller holding the key may act for any `user_ref` it names, which is
  how one integration serves many people. MCP tools, which run for one signed-in
  person, bind `user_ref` to that person, and paying an order asserts the order
  belongs to the caller's `user_ref`.
- NGN only, USDC on Base, one approval site per rail, and chat text can never
  approve anything.

**Current product direction (15 November 2026):** a chat-first stablecoin payment
agent that funds and spends through users' existing cards. Read the
[new scope](docs/STABLECOIN_SCOPE.md) and
[feasibility assessment](docs/research/STABLECOIN_FEASIBILITY_2026-11-15.md).
See the [phased delivery plan](docs/ROADMAP.md) for dependencies and acceptance gates.
Phases 0–1 are underway: [decision register](docs/payments/PHASE0_DECISIONS.md)
and [offline journey demo](docs/payments/DEMO.md). Live payments are disabled.

## Payment prototype

See the [iMessage / Base Sepolia tester flow](docs/payments/TESTER_PROTOTYPE.md):
passkey-reviewed funding/shopping rehearsals and optional testnet wallet checks.
Paycrest fiat and merchant execution remain simulated; guest chat access is gated.

Nigeria only, Paycrest (KYB completed per owner), Base; Verve excluded.
Start the local terminal rehearsal with:

```sh
python3 -m bailey.payments.prototype chat
```

[Prototype instructions](docs/payments/DEMO.md) include public Paycrest rate reads
and the `bailey_payments` agent tool for owner-only chat previews/simulated proposals.
Order completion is simulated; NGN bank payouts are not claimed as direct card top-ups.

## Commerce: the buy tool

Bailey can search an allowlisted Nigerian store, quote an item, start an order and
report its status. `commerce/` holds the TypeScript SDK, the HTTP API and the MCP
server; this branch holds only the Bailey side, which talks to the API over HTTPS:

```sh
export BAILEY_COMMERCE_API_URL=https://commerce.example.test
export BAILEY_COMMERCE_API_KEY=bc_live_...
python3 -m unittest tests.test_commerce_agent tests.test_commerce_webhooks -v
```

The `bailey_commerce` tool is owner-only and direct-message-only. `buy` returns an
approval link and refuses without a `request_key`; only the person can approve, on
the passkey review site. The tool has no approve, execute or pay action, and it
holds no card data. Agent wallets, their limits and Paycrest payouts are described
in [agent wallets](docs/commerce/AGENT_WALLETS.md).

## Stock DCA

Bailey buys tokenized stocks on a schedule, under caps that live in code and not
in a prompt. Two rails do the buying, and each has its own catalogue, its own
signing wallet and its own demo script:

|  | Base | Solana |
| --- | --- | --- |
| catalogue | Coinbase's tokenized stocks (497 tokens, `AAPLc`) | Coingecko's tokenized-stock categories (107 tokens, `AAPLx`) |
| venue | KyberSwap or 0x | Jupiter |
| price | the venue's own quote | Coingecko's pool price |
| extra gate | — | pool depth and price impact, from Coingecko's onchain data |
| docs | [docs/stocks/STOCKS_DCA.md](docs/stocks/STOCKS_DCA.md) | [docs/stocks/STOCKS_SOLANA.md](docs/stocks/STOCKS_SOLANA.md) |
| demo | `node commerce/scripts/stocks-base-demo.ts` | `COINGECKO_API_KEY=… node commerce/scripts/stocks-solana-demo.ts` |

Both rails share one engine: the same caps, the same plans with dip rules, the
same portfolio, and the same MCP server. Every response names the rail it ran on
— `buy.chain`, `plan.chain`, `attempt.chain`. The numbers are the person's to
set: `GET /v1/stocks/limits?user_ref=…` (and the `stock_limits` tool) return their
limits plus a signed link to a page of sliders, which is where they raise or lower
what a buy and a transfer may move.

A live transfer is approved by the person's own passkey, not by a flag in a
request: `POST /v1/stocks/send` answers `approval_required` with a signed link to
`/approve`, and only a verified WebAuthn assertion for those exact terms lets the
retry sign.

A wallet belongs to the person: `GET /v1/stocks/wallets?user_ref=…` and the
`stock_wallets` MCP tool create this person's Base and Solana addresses the first
time they ask and return the same two everywhere after that, and every buy signs
from theirs. Connect from ChatGPT, Claude or the API, and the addresses follow the
account.

`POST /v1/signup` mints a test-mode key so a visitor can try the API without
asking anyone. It is **closed unless an operator opens it**:

- `COMMERCE_SIGNUP=on` opens it on the mock network only. A mainnet deployment
  stays closed however it is asked, because a key minted there can spend.
- `COMMERCE_SIGNUP=secret` with `COMMERCE_SIGNUP_SECRET` (32 characters or more)
  mints a key only for a caller that sends `x-signup-secret: <secret>`, on any
  network. A secret that is missing or too short falls back to closed.

```sh
# open on the mock network
KEY=$(curl -s -X POST https://<host>/v1/signup -H 'content-type: application/json' -d '{"name":"judge"}' | jq -r .api_key)

# gated on any network
KEY=$(curl -s -X POST https://<host>/v1/signup -H 'content-type: application/json' \
  -H "x-signup-secret: $COMMERCE_SIGNUP_SECRET" -d '{"name":"team"}' | jq -r .api_key)
curl -s "https://<host>/v1/stocks?chain=solana" -H "x-api-key: $KEY"
```

Either way it hands out three keys an hour per address. A key can be retired with
`POST /v1/keys/revoke` (it stops working on the very next request) or replaced in
one step with `POST /v1/keys/rotate`, which returns the new key once and retires
the old one.

Data by Coingecko API.

## Existing Hermes personal-assistant prototype

Bailey uses **Nous Research Hermes Agent**, hosted on the existing InstaBox Free
machine `box-1dcd5f`. The primary interface is **iMessage via Photon**.
iMessage is primary and **Slack is the working manual fallback**, with private
owner-only DMs. Real AI replies are verified on both. WhatsApp and Telegram are disabled. See
[Slack setup](docs/SLACK.md) for the app manifest and private token entry.

**Phase 1 remains in progress.** Hermes v0.23.0 is installed on persistent storage.
The updated owner number is registered with Photon; opt-in and a real two-way AI conversation are verified. Nous Portal free-tier inference and structured tool
calling passed. The owner confirmed improved transcription in both channels and playable audio.
Automatic process restart and full reboot persistence/reconnection passed.
Remaining security acceptance checks are tracked in docs/ACCEPTANCE.md.
Backups are deferred by explicit owner preference. Payments are
disabled. **Phase 2 is in progress:** persistent personal tasks and read-only Gmail/Calendar
through Composio are deployed and the owner confirmed a grounded calendar/task
briefing from chat. Operator-gated Gmail/Calendar proposals are also deployed, and an owner-approved
Gmail test draft was saved successfully. Live email-send/calendar-write acceptance,
the task chat round trip, read-only GitHub and research remain outstanding. See
[Phase 2 setup and limits](docs/phase2/COMPOSIO.md). Phases 3–5 have not started.

The full scope is preserved in [the original request](docs/PROJECT_REQUEST.md).
Current setup: [InstaBox and iMessage onboarding](docs/INSTABOX.md).
See [architecture](docs/ARCHITECTURE.md), [security](docs/SECURITY.md),
[operations/recovery](docs/OPERATIONS.md), [acceptance](docs/ACCEPTANCE.md), and
[the roadmap](docs/ROADMAP.md).

## Commerce platform (sdk branch)

The buy tool lives in `commerce/`: a TypeScript SDK, a `/v1` HTTP API and an MCP
server, with Jumia as the first merchant, transfer rails for Paystack and
Flutterwave checkout pages, and a Sapiom card vault behind a flag that is off by
default. Read [commerce/README.md](commerce/README.md) for the assumptions, the
step-1 Jumia smoke evidence, the interface map and the operator checklist.

```sh
cd commerce && npm test && npm run typecheck
node commerce/scripts/jumia-smoke.ts --out ./commerce/local/jumia-smoke
```

Bailey consumes it over HTTP in the separate `feat/bailey-agent` branch, the way an
outside developer would.

## What Bailey reuses

Hermes owns the agent loop, native memory, SQLite conversations, skills, cron,
transcription, audio replies and the Photon adapter. This project provides
configuration and operations helpers, not a second agent framework.

- Identity: `$HERMES_HOME/SOUL.md`; owner/context: `memories/USER.md` and `MEMORY.md`.
- Structured session history: native `state.db`, checked read-only for integrity/WAL.
- Model: `upstage/solar-mini4:free` via Nous Portal free tier, with free-tier request limits.
- Voice: local Faster-Whisper small model, with native dependencies installed;
  optional Groq configuration remains supported. Edge TTS on explicit request.
- Briefings: ask “What do I have today?” in either chat. Automatic morning/evening
  cron jobs are paused; replies stay in the requesting chat.
- Restricted tools: memory, session search, TTS, personal tasks and read-only Gmail/Calendar;
  cron only memory/search.
- Supervision: dedicated unprivileged bailey account and hardened systemd units.
- Backups: root-only, encrypted off-host restic snapshots; configure and restore-test.

## Hosting behavior and costs

The owner accepts InstaBox Free's idle pauses and runtime cap. Local schedules and
health checks cannot execute while paused. An InstaBox HTTPS request can wake an
auto-paused box, but cannot remove maximum-run cooldowns. Account limits can change:
inspect `instabox get box-1dcd5f --json` rather than assuming a fixed cap.

Photon uses its managed iMessage connection and a local supervised sidecar.
No public webhook is needed. An inbound iMessage does not wake a paused box;
reconnection and missed-message behavior still require live testing.

Nous Portal free-tier inference has request limits and variable model availability.
An earlier OpenRouter route hit its free-models-per-day limit on 2026-11-10; Bailey
now uses the Nous Portal free tier. No paid fallback is configured, and
`auxiliary.free_only` blocks paid background auxiliary calls. If the Nous credential
is rejected or a free-tier limit is reached, inspect `hermes auth list nous`, run
`hermes auth reset nous` after confirming the credential is intact, and re-run
`hermes auth add nous --type oauth --no-browser` if re-authentication is required.
Local transcription uses CPU/RAM; Edge TTS is online.
Hosted messaging/model/TTS providers receive relevant data. Off-host backup storage
may incur costs. File permissions and WAL do not encrypt a disk: verify at-rest
volume encryption before storing live credentials/activating the service.

## Existing-box setup

The dedicated `/home/bailey` home is bind-mounted from persistent `/data/bailey`.
The storage drop-in prevents the gateway starting without its mount. Cold-boot
persistence still needs validation. Code is root-owned under `/opt/bailey`.

For a fresh InstaBox only, `deploy/prepare-instabox.sh` performs this storage/account
setup. It refuses an existing home to avoid relocating it accidentally. For a generic
Debian/Ubuntu VPS use `deploy/bootstrap-vps.sh`. Do not repeat either on this box.

The official installer wrapper is `deploy/install-hermes.sh`; Hermes itself is
already installed. Version/commit are recorded in `~/hermes-install-version.txt`.
Use official updates with a verified backup; never auto-upgrade dependencies.

## iMessage onboarding

The existing Photon login and project are retained. The owner's replacement number
was registered on 2026-11-10 and applied to both the allowlist and briefing target.
The owner must send one blue iMessage from that number to the newly assigned Bailey
line to complete Photon's opt-in. See INSTABOX.md for current routing status.

For new deployments only, initialize an empty profile with:

```bash
export PYTHONPATH=/opt/bailey
python3 -m bailey.profile init --home "$HERMES_HOME" --phone YOUR_E164_OWNER_NUMBER --stt local
```

For the existing profile use `bailey.upgrade_channel` after credential setup, as
shown in INSTABOX.md. It archives config privately, preserves credentials/history,
sets the correct Photon recipient and disables other messaging adapters. It does
not initialize another agent or rewrite native memory.

## Validate and activate

`/etc/bailey/runtime.env` records the actual Hermes interpreter/source paths.
Load it as bailey using `set -a; source /etc/bailey/runtime.env; set +a`, then:

```bash
/opt/bailey/deploy/run-helper.sh check-offline
/opt/bailey/deploy/run-helper.sh check
```

The offline check verifies policy and installed APIs without proving credentials.
The normal check additionally requires Photon project credentials and a native Nous Portal credential. The gateway always uses the normal
check. Exact config drift, unknown environment overrides and unexpected tools block
startup; discovery wrappers are checked against the full underlying tool catalog.

Before activation, root must configure `/etc/bailey/backup.env`, a restic password
file, an initialized off-host repository and verified encrypted storage. Instructions
and recovery are in OPERATIONS.md. Then root runs `deploy/activate.sh`.

Keep the Photon sidecar on loopback. No public messaging port is required.

With the gateway running, register native schedules as bailey:

```bash
/opt/bailey/deploy/run-helper.sh schedules
hermes cron list
hermes cron status
hermes cron doctor
```

The reconciliation helper now pauses legacy Bailey briefing jobs and never creates
or resumes schedules. The owner replaced 08:00/20:00 pushes with on-demand requests.
Ask “What do I have today?” or “What is left today?” in either chat; replies stay in
that chat. Slack is a manual fallback, not automatic failover or message mirroring.
Briefings read the primary Google Calendar and persistent tasks through the
`bailey_accounts` and `bailey_tasks` plugin tools; Gmail search is read-only.
Email/calendar writes require a reviewed proposal and private operator approval
and execution. Chat cannot approve or execute. Payments remain unavailable.

## Tests and acceptance

```bash
python3 -m unittest discover -s tests -v
for script in deploy/*.sh; do bash -n "$script" || exit; done
```

### The commerce service must compile

There is no CI runner for this repository, so the compiler is a git hook instead:

```bash
git config core.hooksPath .githooks    # once per clone
GIT_SKIP_TYPECHECK=1 git push          # when skipping is deliberate
```

A push that touches `commerce/` runs `npx tsc --noEmit -p .` there and is refused if
it fails. Two type errors reached merged pull requests before this existed: the only
check on a pull request is GitGuardian's secret scan.

Sixty-three local tests cover owner restrictions, endpoint/config drift, secret
permissions, credential-preserving migration, schedules, SQLite, personal tasks,
bounded account reads, write approval/expiry/tamper/duplicate handling and backup-failure
recovery. All 63 tests and the
installed-Hermes credential/tool policy check passed on the box after the Phase 2
rollout. Fixtures are tests only.
The live sender, voice, messaging, reboot and restore checks are listed
in ACCEPTANCE.md; configuration existence is not live evidence.
