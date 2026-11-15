// Operator-only provisioning. No signing or transfer operation is exposed to the model.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { initiateDeveloperControlledWalletsClient } from '@circle-fin/developer-controlled-wallets';

const path = resolve(process.env.BAILEY_CIRCLE_STATE || 'local/circle/wallet.json');
const apiKey = process.env.CIRCLE_API_KEY;
const entitySecret = process.env.ENTITY_SECRET;
if (!apiKey || !/^[0-9a-f]{64}$/i.test(entitySecret || '')) {
  throw new Error('Private CIRCLE_API_KEY and registered 32-byte hex ENTITY_SECRET are required');
}
let state;
try { state = JSON.parse(readFileSync(path, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
state ??= { network: 'BASE-SEPOLIA', accountType: 'SCA', setRequest: randomUUID(), walletRequest: randomUUID() };
if (state.network !== 'BASE-SEPOLIA' || state.accountType !== 'SCA') throw new Error('Base Sepolia SCA only');
function save() {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(state, null, 2), { mode: 0o600 });
}
// Persist request IDs before external writes so a timeout can be retried safely.
save();
const client = initiateDeveloperControlledWalletsClient({ apiKey, entitySecret });
try {
  if (!state.walletSetId) {
    const response = await client.createWalletSet({ name: 'Bailey testnet', idempotencyKey: state.setRequest });
    state.walletSetId = response.data?.walletSet?.id;
    if (!state.walletSetId) throw new Error('Missing wallet set');
    save();
  }
  if (!state.walletId) {
    const response = await client.createWallets({ walletSetId: state.walletSetId, blockchains: ['BASE-SEPOLIA'], count: 1,
      accountType: 'SCA', idempotencyKey: state.walletRequest, metadata: [{ name: 'Bailey agent test wallet' }] });
    const wallet = response.data?.wallets?.[0];
    if (!wallet?.id || wallet.blockchain !== 'BASE-SEPOLIA') throw new Error('Unexpected wallet response');
    state.walletId = wallet.id; state.address = wallet.address;
    save();
  }
  const wallet = (await client.getWallet({ id: state.walletId })).data?.wallet;
  if (wallet?.blockchain !== 'BASE-SEPOLIA' || wallet.address !== state.address) throw new Error('Wallet binding mismatch');
  const balances = (await client.getWalletTokenBalance({ id: state.walletId })).data?.tokenBalances ?? [];
  console.log(JSON.stringify({ network: state.network, walletId: state.walletId, address: state.address, balances, transfersEnabled: false }));
} catch {
  // SDK errors may include request headers. Never dump them into logs or chat.
  console.error('Circle operation failed. Retry with the same private state file; inspect Circle Console privately.');
  process.exitCode = 1;
}
