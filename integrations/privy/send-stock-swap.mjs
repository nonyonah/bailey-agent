// Private signer for tokenized-stock swaps. Fixed request shapes only: no generic
// calldata passthrough, no arbitrary target, no second chain. Input comes from the
// commerce service over stdin; nothing here is reachable from a model tool.
import { PrivyClient } from '@privy-io/node';
import { authContext, signerFailure } from './authorization.mjs';
import { readFileSync } from 'node:fs';

const BASE_MAINNET = 8453;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CALLDATA = /^0x[0-9a-fA-F]{0,200000}$/;
const VALUE = /^0x[0-9a-fA-F]{1,32}$/;
const WALLET_ID = /^[A-Za-z0-9]{8,64}$/;
// USDC on Base, and the ceiling on a transfer this script will sign.
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SEND_USDC_CAP = 25_000_000n;
const SEND_NATIVE_CAP = 50_000_000_000_000_000n;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;
// The aggregator routers this service uses; a swap to anywhere else is refused.
const ROUTERS = new Set(
  (process.env.STOCKS_ROUTERS ?? '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5,0xDEF1C0ded9bec7F1a1670819833240f027b25EfF')
    .split(',')
    .map((router) => router.trim().toLowerCase())
    .filter(Boolean),
);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function client() {
  const appId = process.env.PRIVY_APP_ID;
  const appSecret = process.env.PRIVY_APP_SECRET;
  // The authorization key belongs to a key quorum, and a wallet the app owns
  // outright has none to present, so only the app's own credentials are required.
  if (!appId || !appSecret) fail('Privy credentials are not configured');
  return new PrivyClient({ appId, appSecret });
}

/**
 * Which wallet signs. Every person trades from their own, so the id travels with
 * the request; the deployment's own wallet remains the default for a price probe.
 */
function walletId(request) {
  const id = request.wallet_id ?? process.env.PRIVY_STOCK_WALLET_ID ?? process.env.PRIVY_WALLET_ID;
  if (!id || !WALLET_ID.test(id)) fail('A Privy wallet id is required');
  return id;
}

/**
 * A wallet this app owns, created for one person and reused for them. The
 * idempotency key is derived from who they are, so a retried request returns the
 * same wallet instead of a second one.
 */
async function createWallet(privy, request) {
  const key = request.idempotency_key;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) fail('An idempotency key is required');
  // Creating a wallet is the app's own act, not the wallet's: Privy authenticates
  // it with the app credentials alone, and sending an authorization with it is a
  // 400 rather than a stricter check.
  const wallet = await privy.wallets().create({ chain_type: 'ethereum', idempotency_key: key });
  if (wallet.chain_type !== 'ethereum' || typeof wallet.id !== 'string' || !ADDRESS.test(wallet.address)) {
    fail('Privy returned an unexpected wallet');
  }
  process.stdout.write(JSON.stringify({ wallet_id: wallet.id, address: wallet.address }));
}

const raw = readFileSync(0, 'utf8');
let request;
try {
  request = JSON.parse(raw);
} catch {
  fail('Request must be JSON');
}

try {
  const privy = client();

  if (request.kind === 'create') {
    await createWallet(privy, request);
  } else {
    const wallet = await privy.wallets().get(walletId(request));
    if (wallet.chain_type !== 'ethereum') fail('The configured wallet is not an Ethereum wallet');

    if (request.kind === 'address') {
      process.stdout.write(JSON.stringify({ address: wallet.address }));
    } else if (request.kind === 'send') {
      if (request.chain_id !== BASE_MAINNET) fail('Only Base mainnet is served here');
      if (typeof request.to !== 'string' || !ADDRESS.test(request.to)) fail('Invalid target');
      if (!ROUTERS.has(request.to.toLowerCase())) fail('That target is not a swap router this service uses');
      if (typeof request.data !== 'string' || !CALLDATA.test(request.data)) fail('Invalid calldata');
      if (typeof request.value !== 'string' || !VALUE.test(request.value)) fail('Invalid value');
      const result = await privy.wallets().ethereum().sendTransaction(walletId(request), {
        caip2: 'eip155:8453',
        idempotency_key: request.idempotency_key ?? undefined,
        ...authContext(),
        params: {
          transaction: { to: request.to, data: request.data, value: request.value, chain_id: BASE_MAINNET },
        },
      });
      if (result.caip2 !== 'eip155:8453' || !/^0x[0-9a-f]{64}$/i.test(result.hash)) fail('Unexpected Privy response');
      process.stdout.write(JSON.stringify({ hash: result.hash, chain_id: BASE_MAINNET }));
    } else if (request.kind === 'transfer') {
      if (request.chain_id !== BASE_MAINNET) fail('Only Base mainnet is served here');
      if (typeof request.to !== 'string' || !ADDRESS.test(request.to)) fail('Invalid recipient');
      if (request.asset !== 'usdc' && request.asset !== 'native') fail('Invalid asset');
      if (typeof request.amount_units !== 'string' || !/^[1-9]\d{0,20}$/.test(request.amount_units)) fail('Invalid amount');
      const units = BigInt(request.amount_units);
      const isUsdc = request.asset === 'usdc';
      if (units > (isUsdc ? SEND_USDC_CAP : SEND_NATIVE_CAP)) fail('That transfer is over the cap');
      // Built here, not passed in: a transfer can only ever be one ERC-20 transfer
      // or one plain value move, so there is no calldata for a caller to shape.
      const target = isUsdc ? USDC : request.to;
      const data = isUsdc
        ? `0xa9059cbb${request.to.replace(/^0x/, '').toLowerCase().padStart(64, '0')}${units.toString(16).padStart(64, '0')}`
        : '0x';
      const value = isUsdc ? '0x0' : `0x${units.toString(16)}`;
      const result = await privy.wallets().ethereum().sendTransaction(walletId(request), {
        caip2: 'eip155:8453',
        idempotency_key: request.idempotency_key ?? undefined,
        ...authContext(),
        params: { transaction: { to: target, data, value, chain_id: BASE_MAINNET } },
      });
      if (result.caip2 !== 'eip155:8453' || !/^0x[0-9a-f]{64}$/i.test(result.hash)) fail('Unexpected Privy response');
      process.stdout.write(JSON.stringify({ hash: result.hash, chain_id: BASE_MAINNET }));
    } else {
      fail('Unknown request kind');
    }
  }
} catch (error) {
  // Never echo provider errors: they can carry credential-bearing request details.
  fail(signerFailure(error));
}
