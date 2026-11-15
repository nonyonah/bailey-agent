// Operator-only wallet creation. No transfer/sign/export entry point.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PrivyClient } from '@privy-io/node';

const appId = process.env.PRIVY_APP_ID;
const appSecret = process.env.PRIVY_APP_SECRET;
const ownerId = process.env.PRIVY_WALLET_OWNER_ID;
const path = resolve(process.env.BAILEY_PRIVY_STATE || 'local/privy/wallet.json');
if (!appId || !appSecret || !ownerId) {
  throw new Error('Private PRIVY_APP_ID, PRIVY_APP_SECRET and PRIVY_WALLET_OWNER_ID are required');
}
let state;
try { state = JSON.parse(readFileSync(path, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
state ??= { provider: 'privy', appId, ownerId, chainId: 84532, requestId: randomUUID() };
if (state.provider !== 'privy' || state.chainId !== 84532 || state.appId !== appId || state.ownerId !== ownerId) {
  throw new Error('Existing wallet state does not match the app, owner or Base Sepolia configuration');
}
function save() {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
}
// Persist request identity before calling Privy. Preserve this file on retries.
save();
const privy = new PrivyClient({ appId, appSecret });
try {
  if (!state.walletId) {
    const wallet = await privy.wallets().create({ chain_type: 'ethereum', owner_id: ownerId,
      idempotency_key: state.requestId });
    if (!wallet.id || wallet.chain_type !== 'ethereum' || wallet.owner_id !== ownerId || !/^0x[0-9a-f]{40}$/i.test(wallet.address)) {
      throw new Error('Unexpected wallet binding');
    }
    state.walletId = wallet.id; state.address = wallet.address;
    save();
  }
  const wallet = await privy.wallets().get(state.walletId);
  if (wallet.owner_id !== ownerId || wallet.address !== state.address || wallet.chain_type !== 'ethereum') {
    throw new Error('Wallet binding mismatch');
  }
  console.log(JSON.stringify({ provider: 'privy', walletId: state.walletId, address: state.address,
    intendedNetwork: 'Base Sepolia', chainId: 84532, transfersEnabled: false }));
} catch {
  // SDK exceptions may contain credentials. Never dump raw errors.
  console.error('Privy provisioning failed. Preserve the state file and inspect the Privy dashboard privately.');
  process.exitCode = 1;
}
