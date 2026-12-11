// Private signer for Solana tokenized-stock swaps. Fixed request shapes only: one
// base64 Jupiter transaction, signed and broadcast by a Privy wallet this app owns.
// Input comes from the commerce service over stdin; nothing here is reachable from
// a model tool.
//
// The guards are byte checks, not a parser: before signing, the transaction must
// contain the wallet's own 32-byte public key and the program id of an allowed
// swap router. A transaction that calls anything else is refused, so a bug or a
// compromise on the caller's side cannot turn this into a general-purpose signer.
import { PrivyClient } from '@privy-io/node';
import { readFileSync } from 'node:fs';

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const TRANSACTION = /^[A-Za-z0-9+/=]{100,20000}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Jupiter's aggregator, the router this service builds every stock swap through.
const ROUTER_PROGRAMS = new Set(
  (process.env.SOLANA_ROUTER_PROGRAMS ?? 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4').split(',').map((id) => id.trim()).filter(Boolean),
);

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * Only an app whose wallet sits behind a key quorum needs a signed authorization,
 * and only then is the private key part of the configuration. Sending a placeholder
 * along would be worse than sending nothing.
 */
function authContext() {
  const key = String(process.env.PRIVY_AUTHORIZATION_PRIVATE_KEY ?? '').trim();
  return key.length >= 32 ? { authorization_context: { authorization_private_keys: [key] } } : {};
}

/** Base58 to bytes, the small version: enough for a 32-byte key, no dependency. */
function decodeBase58(text) {
  const bytes = [];
  for (const character of text) {
    let carry = BASE58.indexOf(character);
    if (carry < 0) return null;
    for (let index = 0; index < bytes.length; index += 1) {
      carry += bytes[index] * 58;
      bytes[index] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const character of text) {
    if (character !== '1') break;
    bytes.push(0);
  }
  return Buffer.from(bytes.reverse());
}

function client() {
  const appId = process.env.PRIVY_APP_ID;
  const appSecret = process.env.PRIVY_APP_SECRET;
  // The authorization key belongs to a key quorum, and a wallet the app owns
  // outright has none to present, so only the app's own credentials are required.
  if (!appId || !appSecret) fail('Privy credentials are not configured');
  return new PrivyClient({ appId, appSecret });
}

function walletId() {
  const id = process.env.PRIVY_SOLANA_WALLET_ID || process.env.PRIVY_WALLET_ID;
  if (!id || !/^[A-Za-z0-9]{8,64}$/.test(id)) fail('A Privy wallet id is required');
  return id;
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
  const wallet = await privy.wallets().get(walletId());
  if (wallet.chain_type !== 'solana') fail('The configured wallet is not a Solana wallet');

  if (request.kind === 'address') {
    process.stdout.write(JSON.stringify({ address: wallet.address }));
  } else if (request.kind === 'send') {
    if (typeof request.input_mint !== 'string' || !MINT.test(request.input_mint)) fail('Invalid input mint');
    if (typeof request.output_mint !== 'string' || !MINT.test(request.output_mint)) fail('Invalid output mint');
    if (typeof request.transaction !== 'string' || !TRANSACTION.test(request.transaction)) fail('Invalid transaction');

    const bytes = Buffer.from(request.transaction, 'base64');
    if (bytes.length < 200) fail('Invalid transaction');

    const owner = decodeBase58(wallet.address);
    if (!owner || owner.length !== 32) fail('The wallet address did not decode');
    if (!bytes.includes(owner)) fail('The transaction does not pay for itself out of this wallet');

    const routes = [...ROUTER_PROGRAMS].map(decodeBase58).filter((key) => key && key.length === 32);
    if (routes.length === 0) fail('No swap router is configured');
    if (!routes.some((key) => bytes.includes(key))) fail('That transaction does not call a swap router this service uses');

    const result = await privy.wallets().solana().signAndSendTransaction(walletId(), {
      caip2: SOLANA_MAINNET,
      transaction: request.transaction,
      ...authContext(),
    });
    if (result.caip2 !== SOLANA_MAINNET || typeof result.hash !== 'string' || result.hash === '') {
      fail('Unexpected Privy response');
    }
    process.stdout.write(JSON.stringify({ signature: result.hash }));
  } else {
    fail('Unknown request kind');
  }
} catch {
  // Never echo provider errors: they can carry credential-bearing request details.
  fail('The signer could not complete the request');
}
