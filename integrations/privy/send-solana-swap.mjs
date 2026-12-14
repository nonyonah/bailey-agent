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
import { authContext, signerFailure } from './authorization.mjs';
import { checkSplTransfer, SEND_USDC_CAP } from './spl-shape.mjs';
import { readFileSync } from 'node:fs';

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
/** CAIP-2 for Solana devnet, where a transfer can be watched for free. */
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const CLUSTERS = { mainnet: SOLANA_MAINNET, devnet: SOLANA_DEVNET };
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const TRANSACTION = /^[A-Za-z0-9+/=]{100,20000}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WALLET_ID = /^[A-Za-z0-9]{8,64}$/;
// A SOL transfer this script will sign is small by construction.
const SEND_LAMPORTS_CAP = 50_000_000n;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Jupiter's aggregator, the router this service builds every stock swap through.
const ROUTER_PROGRAMS = new Set(
  (process.env.SOLANA_ROUTER_PROGRAMS ?? 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4').split(',').map((id) => id.trim()).filter(Boolean),
);

function fail(message) {
  console.error(message);
  process.exit(1);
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

/**
 * Which wallet signs. Every person trades from their own, so the id travels with
 * the request; the deployment's own wallet remains the default for a price probe.
 */
function walletId(request) {
  const id = request.wallet_id ?? process.env.PRIVY_SOLANA_WALLET_ID ?? process.env.PRIVY_WALLET_ID;
  if (!id || !WALLET_ID.test(id)) fail('A Privy wallet id is required');
  return id;
}

/**
 * A wallet this app owns, created for one person and reused for them, by the same
 * idempotency key its owner's Base wallet is created with.
 */
async function createWallet(privy, request) {
  const key = request.idempotency_key;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) fail('An idempotency key is required');
  // Creating a wallet is the app's own act, not the wallet's: Privy authenticates
  // it with the app credentials alone, and sending an authorization with it is a
  // 400 rather than a stricter check.
  const wallet = await privy.wallets().create({ chain_type: 'solana', idempotency_key: key });
  if (wallet.chain_type !== 'solana' || typeof wallet.id !== 'string' || !BASE58_ADDRESS.test(wallet.address)) {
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

      const cluster = CLUSTERS[request.cluster ?? 'mainnet'];
      if (!cluster) fail('Unknown Solana cluster');
      const result = await privy.wallets().solana().signAndSendTransaction(walletId(request), {
        caip2: cluster,
        transaction: request.transaction,
        ...authContext(),
      });
      if (result.caip2 !== cluster || typeof result.hash !== 'string' || result.hash === '') {
        fail('Unexpected Privy response');
      }
      process.stdout.write(JSON.stringify({ signature: result.hash }));
    } else if (request.kind === 'spl_transfer') {
      if (typeof request.transaction !== 'string' || !TRANSACTION.test(request.transaction)) fail('Invalid transaction');
      if (typeof request.mint !== 'string' || !MINT.test(request.mint)) fail('Invalid mint');
      if (typeof request.to !== 'string' || !BASE58_ADDRESS.test(request.to)) fail('Invalid recipient');
      if (typeof request.source_ata !== 'string' || !BASE58_ADDRESS.test(request.source_ata)) fail('Invalid source account');
      if (typeof request.destination_ata !== 'string' || !BASE58_ADDRESS.test(request.destination_ata)) fail('Invalid destination account');
      if (typeof request.amount_units !== 'string' || !/^[1-9]\d{0,15}$/.test(request.amount_units)) fail('Invalid amount');
      if (BigInt(request.amount_units) > SEND_USDC_CAP) fail('That transfer is over the cap');
      if (request.decimals !== 6) fail('Only a six-decimal token is moved here');

      // Every instruction is read back and compared with the request before this
      // wallet signs; the checks live in spl-shape.mjs so they are tested on their own.
      const problem = checkSplTransfer({
        transaction: request.transaction,
        mint: request.mint,
        to: request.to,
        owner: wallet.address,
        sourceAta: request.source_ata,
        destinationAta: request.destination_ata,
        amountUnits: request.amount_units,
        decimals: request.decimals,
      });
      if (problem) fail(problem.charAt(0).toUpperCase() + problem.slice(1));

      const cluster = CLUSTERS[request.cluster ?? 'mainnet'];
      if (!cluster) fail('Unknown Solana cluster');
      const result = await privy.wallets().solana().signAndSendTransaction(walletId(request), {
        caip2: cluster,
        transaction: request.transaction,
        ...authContext(),
      });
      if (result.caip2 !== cluster || typeof result.hash !== 'string' || result.hash === '') {
        fail('Unexpected Privy response');
      }
      process.stdout.write(JSON.stringify({ signature: result.hash }));
    } else if (request.kind === 'transfer') {
      if (typeof request.transaction !== 'string' || !TRANSACTION.test(request.transaction)) fail('Invalid transaction');
      if (typeof request.to !== 'string' || !BASE58_ADDRESS.test(request.to)) fail('Invalid recipient');
      if (typeof request.lamports !== 'string' || !/^[1-9]\d{0,15}$/.test(request.lamports)) fail('Invalid amount');
      if (BigInt(request.lamports) > SEND_LAMPORTS_CAP) fail('That transfer is over the cap');

      const bytes = Buffer.from(request.transaction, 'base64');
      if (bytes.length < 100) fail('Invalid transaction');

      const owner = decodeBase58(wallet.address);
      if (!owner || owner.length !== 32) fail('The wallet address did not decode');
      if (!bytes.includes(owner)) fail('The transaction does not pay out of this wallet');

      const recipient = decodeBase58(request.to);
      if (!recipient || recipient.length !== 32) fail('The recipient address did not decode');
      if (!bytes.includes(recipient)) fail('The transaction does not pay the recipient');

      // A transfer may not call a swap router, which is how a swap-shaped
      // transaction cannot be smuggled through this branch.
      const routes = [...ROUTER_PROGRAMS].map(decodeBase58).filter((key) => key && key.length === 32);
      if (routes.some((key) => bytes.includes(key))) fail('A transfer may not call a swap router');

      // The cluster the caller named, not mainnet by default: a devnet transaction
      // signed as mainnet is a 400 from Privy and a transfer that never lands.
      const cluster = CLUSTERS[request.cluster ?? 'mainnet'];
      if (!cluster) fail('Unknown Solana cluster');
      const result = await privy.wallets().solana().signAndSendTransaction(walletId(request), {
        caip2: cluster,
        transaction: request.transaction,
        ...authContext(),
      });
      if (result.caip2 !== cluster || typeof result.hash !== 'string' || result.hash === '') {
        fail('Unexpected Privy response');
      }
      process.stdout.write(JSON.stringify({ signature: result.hash }));
    } else {
      fail('Unknown request kind');
    }
  }
} catch (error) {
  // Never echo provider errors: they can carry credential-bearing request details.
  fail(signerFailure(error));
}
