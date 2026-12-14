// Operator-only wallet assignment, for both rails Bailey trades on.
//
// Creates (or finds) one Base wallet and one Solana wallet for the agent, then
// writes their ids where the signer scripts read them. Nothing here can sign,
// transfer or export: a wallet that exists is only useful once a signer script is
// pointed at it, and that script validates every request on its own.
//
//   PRIVY_APP_ID=… PRIVY_APP_SECRET=… PRIVY_AUTHORIZATION_PRIVATE_KEY=… \
//     node integrations/privy/assign-agent-wallets.mjs
//
// Reads and writes state at $BAILEY_AGENT_WALLETS (default local/privy/agent-wallets.json),
// so a second run is idempotent and reports what already exists.
import { PrivyClient } from '@privy-io/node';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const appId = process.env.PRIVY_APP_ID;
const appSecret = process.env.PRIVY_APP_SECRET;
const authorizationKey = process.env.PRIVY_AUTHORIZATION_PRIVATE_KEY;
const ownerId = process.env.PRIVY_WALLET_OWNER_ID || null;
const statePath = resolve(process.env.BAILEY_AGENT_WALLETS || 'local/privy/agent-wallets.json');

if (!appId || !appSecret || !authorizationKey) {
  console.error('Privy credentials are not configured');
  process.exit(1);
}

const privy = new PrivyClient({ appId, appSecret });
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { appId, wallets: {} };

if (state.appId !== appId) {
  console.error('Existing wallet state belongs to a different Privy app');
  process.exit(1);
}

async function existing(chainType) {
  for await (const wallet of privy.wallets().list({ chain_type: chainType, limit: 20 })) {
    // Only wallets this app made for the agent, never a person's own.
    if (wallet.chain_type !== chainType) continue;
    if (ownerId ? wallet.owner_id === ownerId : true) return wallet;
  }
  return null;
}

async function assign(chainType, label) {
  const known = state.wallets[chainType];
  if (known?.walletId) return { ...known, created: false };
  const found = await existing(chainType);
  if (found) {
    state.wallets[chainType] = { walletId: found.id, address: found.address, label };
    return { ...state.wallets[chainType], created: false };
  }
  const wallet = await privy.wallets().create({
    chain_type: chainType,
    display_name: label,
    ...(ownerId ? { owner_id: ownerId } : {}),
    authorization_context: { authorization_private_keys: [authorizationKey] },
  });
  if (wallet.chain_type !== chainType || !wallet.id || !wallet.address) {
    throw new Error(`Privy returned an unexpected ${chainType} wallet`);
  }
  state.wallets[chainType] = { walletId: wallet.id, address: wallet.address, label };
  return { ...state.wallets[chainType], created: true };
}

const base = await assign('ethereum', 'bailey-base-agent');
const solana = await assign('solana', 'bailey-solana-agent');

mkdirSync(dirname(statePath), { recursive: true });
writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });

// Addresses are public; ids go to the operator's environment, not to a chat log.
console.log(JSON.stringify({
  state: statePath,
  base: { address: base.address, created: base.created, walletId: base.walletId },
  solana: { address: solana.address, created: solana.created, walletId: solana.walletId },
}, null, 2));
