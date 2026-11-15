# Privy agent wallet

Owner decision, 15 November 2026: use Privy; Circle setup is deferred.
The operator-only adapter in `integrations/privy` creates an Ethereum wallet
owned by an explicit authorization-key quorum. No wallet private key is exposed
to the model. No signing, transfer, export, or policy-changing command is provided.
The wallet address is EVM-wide: the configured Base Sepolia chain ID (84532)
is an application restriction, not a claim that an Ethereum address is testnet-only.

## Private setup

1. Open your existing app at https://dashboard.privy.io/.
2. Obtain its app ID and app secret. Keep the secret outside chat and source control.
3. Create/select an authorization key for the wallet owner in the dashboard.
   Keep its private key in private backend storage; record its key quorum ID as
   `PRIVY_WALLET_OWNER_ID`. Do not use a user ID or the app ID in this field.
4. Load `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, and `PRIVY_WALLET_OWNER_ID`
   into the operator process environment privately. Do not place credentials
   in Hermes's model/gateway environment.
5. In `integrations/privy`, run `npm ci`, then `npm run provision`.
   Set `BAILEY_PRIVY_STATE` to an absolute private persistent path outside the
   repository. The default is `local/privy/wallet.json` under the current directory.
   Preserve this state across retries; it contains the provisioning idempotency key.
   Run only one provisioner at a time against a state file.

Alternatively, after installing dependencies, run from the repository root:
`python3 integrations/privy/setup.py`. This prompts for all three values with
hidden input, passes them only to the provisioning subprocess, and saves only
wallet metadata under `~/.config/bailey/privy/wallet.json`. It does not store
the app secret. Run this in your own terminal, not in an agent-visible shell.

Current status (15 November 2026): owner ran the private setup; local wallet
metadata is present with private permissions and intended chain ID 84532.
Public Base Sepolia RPC verified zero test ETH and zero test USDC at the time
of the check. This confirms public balances, not fresh Privy ownership validation.
No credentials or authorization private keys were retained by the setup command.
The wallet is not yet connected to deployed iMessage transaction execution.
`bailey_payments wallet_address` reads a separate operator-installed public record
at `/etc/bailey/agent-wallet.json` (`provider`, `chainId`, `address` only).
It returns the configured Base Sepolia deposit address without accessing Privy
credentials or asserting current balances. The existing messaging allowlist applies.
Existing passkey simulation remains operational. Before enabling
onchain transfers, enforce Base Sepolia/token/amount restrictions with Privy
policies and server validation, connect immutable passkey-approved proposals,
and test confirmed receipts and retry handling. Creating a wallet does not
complete that execution flow. No mainnet funds should be deposited for this pilot.

## Sponsored test flow

The new worker requests `sponsor: true` on `eip155:84532`; it never falls back to
an unsponsored or mainnet transaction. A fixed 0.01 test USDC self-transfer is
prepared in iMessage and bound to the enrolled user's wallet. WebAuthn approval
queues it for at most 90 seconds; approval alone does not mean it was sent.
Up to ten such approvals per user per rolling day are allowed.
The worker records broadcast hashes, verifies a mined successful receipt and the
exact USDC Transfer event, then marks confirmed. A timeout becomes
`submission_unknown` and requires operator reconciliation before any retry.
Bank, card and simulated balances are unchanged by this test.

Wallets are now stored by internal tester ID, with unique wallet IDs and addresses.
An unprovisioned person gets an error, never another person's wallet. Linked
phone/email identities resolve to the same user. There is no automatic new-user
wallet provisioning yet; operator provisioning and binding is required.

Install the worker code and systemd unit before running
`python3 integrations/privy/configure-worker.py` in a private terminal. It prompts
for the app secret and saved owner authorization private key, uploads them to a
root-only service environment, and enables the worker. Neither credential is
given to Hermes. The service's root identity prevents the gateway user from
reading its process environment; filesystem access is restricted by systemd.
The database and approval verifier still share the same host and trust boundary.
This is an owner-only prototype, not independently isolated production custody.
Privy-enforced policies and separate authorization storage remain launch gates.

If the authorization private key was not saved, Privy cannot retrieve it.
Check your password manager/private files first. A new key does not by itself
control an existing wallet: ownership changes require an authorized existing
owner. A replacement test wallet is possible with explicit owner agreement;
do not silently reassign the existing wallet or claim its test tokens moved.

The owner explicitly requested a replacement on 15 November 2026. Run privately:
`python3 integrations/privy/replace-wallet.py`. It asks once for the app secret,
generates a P-256 key using the official SDK, saves it mode 0600 outside the repo,
creates a replacement wallet, archives old metadata and installs the private worker
on the selected InstaBox. It does not transfer or recover the old 20 test USDC.
Keep a secure backup of the new authorization key; its path is stored in private
wallet metadata. The app secret is not retained on the Mac by this flow.
Refill the new address using a Base Sepolia test USDC faucet, then ask Bailey to
prepare `testnet_self_transfer` and approve the exact request with your passkey.
The backend replacement records the old binding, cancels old open proposals and
refuses replacement while an onchain submission remains unresolved.

Deployment verification: InstaBox connectivity was restored and the sponsored
release passed 109 tests locally and on the box. The replacement owner wallet
binding is active, its old binding is archived, and the simulation ledger audit
passes. Gateway and review services are active. Public RPC shows zero test USDC
in the replacement at the time checked. Private worker credentials remain pending.
Run `python3 integrations/privy/configure-worker.py` privately to start the signer;
it loads the saved replacement key and prompts for the app secret. Fund the new
address with test USDC before attempting the passkey-approved check.

## Session handoff

Owner reports the private worker configuration completed. They deferred the
replacement wallet's test-USDC funding and sponsored transaction check until the
next session. No sponsored transaction has been verified or claimed successful.
The latest Node request-builder tests and operator reconciliation improvements
are committed source changes awaiting deployment; the running release passed
109 Python tests. Resume by checking worker state without exposing credentials,
deploying the remaining changes, checking the new wallet balance and requesting
one passkey-approved sponsored self-transfer. Keep owner-only access unchanged.

Manual reconciliation is operator-only. Inspect Privy's record to associate a
hash with the exact proposal, then use `reconcile-receipt` with the proposal ID,
transaction hash and evidence/reason. The code verifies the network and matching
USDC receipt event; it cannot infer the proposal-to-hash association by itself.
Uncertain submissions block preparing another onchain check; neither a process
restart nor a provider timeout automatically resends one.

References: [Node setup](https://docs.privy.io/basics/nodeJS/setup),
[wallet creation](https://docs.privy.io/wallets/wallets/create/create-a-wallet),
[owner controls](https://docs.privy.io/controls/authorization-keys/owners/overview).
