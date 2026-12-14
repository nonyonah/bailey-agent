// The one transfer shape this service signs on Base, kept out of the script so a
// test can hold it still: which USDC a chain uses, how the calldata is built, and
// the caps that refuse anything larger. The script does nothing but call this and
// hand the result to Privy, so there is no second place for the rules to differ.

export const BASE_MAINNET = 8453;
export const BASE_SEPOLIA = 84532;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The USDC contract and CAIP-2 network for each chain this script serves. */
export const CHAINS = {
  [BASE_MAINNET]: { caip2: 'eip155:8453', usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  [BASE_SEPOLIA]: { caip2: 'eip155:84532', usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
};

export const SEND_USDC_CAP = 25_000_000n;
export const SEND_NATIVE_CAP = 50_000_000_000_000_000n;

/**
 * One ERC-20 transfer or one plain value move, built here rather than accepted
 * from the caller: a transfer can never be shaped into a call to something else.
 */
export function buildBaseTransfer(request) {
  const chain = CHAINS[request.chain_id];
  if (!chain) throw new Error('Only Base mainnet and Base Sepolia are served here');
  if (typeof request.to !== 'string' || !ADDRESS.test(request.to)) throw new Error('Invalid recipient');
  if (request.asset !== 'usdc' && request.asset !== 'native') throw new Error('Invalid asset');
  if (typeof request.amount_units !== 'string' || !/^[1-9]\d{0,20}$/.test(request.amount_units)) {
    throw new Error('Invalid amount');
  }
  const units = BigInt(request.amount_units);
  const isUsdc = request.asset === 'usdc';
  if (units > (isUsdc ? SEND_USDC_CAP : SEND_NATIVE_CAP)) throw new Error('That transfer is over the cap');

  const to = isUsdc ? chain.usdc : request.to;
  const data = isUsdc
    ? `0xa9059cbb${request.to.replace(/^0x/, '').toLowerCase().padStart(64, '0')}${units.toString(16).padStart(64, '0')}`
    : '0x';
  const value = isUsdc ? '0x0' : `0x${units.toString(16)}`;

  return {
    caip2: chain.caip2,
    chain_id: request.chain_id,
    transaction: { to, data, value, chain_id: request.chain_id },
  };
}
