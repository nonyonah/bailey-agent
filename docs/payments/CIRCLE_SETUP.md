# Circle agent wallet — Base Sepolia

**Deferred:** owner selected Privy on 15 November 2026. Use
[PRIVY_SETUP.md](PRIVY_SETUP.md). This adapter was never provisioned.

Historical preparation for Circle developer-controlled wallets follows.
The operator controls custody; Bailey does not own an independent secret.
The operator-only adapter in `integrations/circle` provisions one Base Sepolia
smart contract account and reads its token balances. It does not transfer funds.
It is prepared locally, not yet provisioned or connected to the chat workflow.

Create a Circle developer account and test API key. Generate and register your
entity secret yourself using Circle's official guide, and keep its recovery
file outside this repository. Never paste either secret into chat.

https://developers.circle.com/wallets/dev-controlled/register-entity-secret

Install with `npm ci` inside `integrations/circle`. Run `npm run provision`
with `CIRCLE_API_KEY` and `ENTITY_SECRET` loaded privately into that process.
Use a separate backend environment, not the Hermes model/gateway environment.
`BAILEY_CIRCLE_STATE` must point to a private persistent operator state file;
its default is `local/circle/wallet.json` relative to the working directory.
Preserve it between retries: it contains persisted UUID request IDs preventing
duplicate provisioning after network timeouts. Do not run two provisioners
against the same state file concurrently.

Network is fixed to `BASE-SEPOLIA` (84532). No mainnet or transfer command is
provided. Next gate: verify the created wallet and faucet balances, then wire
test transfers through immutable passkey-approved proposals and receipt checks.

Shopping investigation: the deployed owner ledger confirms a settled notebook
purchase, a real simulation receipt, 12,000.00 SIM_NGN and 89.90 SIM_USDC.
Raw balance units were ambiguous in model tool output; formatted balances and
explicit reporting instructions now remove that ambiguity.
