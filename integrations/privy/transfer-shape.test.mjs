// The transfer shape is the only place a Base transfer's calldata, USDC contract
// and caps are decided, so these hold it still: the same request must build the
// same bytes on both networks, and anything over a cap must not build at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_MAINNET, BASE_SEPOLIA, CHAINS, buildBaseTransfer, SEND_USDC_CAP } from './transfer-shape.mjs';

const RECIPIENT = `0x${'b7'.repeat(20)}`;
const TRANSFER_SELECTOR = '0xa9059cbb';

test('mainnet USDC calls the mainnet contract with the recipient and amount', () => {
  const shape = buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'usdc', to: RECIPIENT, amount_units: '1500000' });
  assert.equal(shape.caip2, 'eip155:8453');
  assert.equal(shape.chain_id, BASE_MAINNET);
  assert.equal(shape.transaction.to, CHAINS[BASE_MAINNET].usdc);
  assert.equal(shape.transaction.value, '0x0');
  assert.equal(
    shape.transaction.data,
    `${TRANSFER_SELECTOR}${RECIPIENT.slice(2).padStart(64, '0')}${(1_500_000).toString(16).padStart(64, '0')}`,
  );
});

test('Sepolia USDC calls Sepolia’s own contract, on Sepolia’s chain', () => {
  const shape = buildBaseTransfer({ chain_id: BASE_SEPOLIA, asset: 'usdc', to: RECIPIENT, amount_units: '1000000' });
  assert.equal(shape.caip2, 'eip155:84532');
  assert.equal(shape.chain_id, BASE_SEPOLIA);
  assert.equal(shape.transaction.chain_id, BASE_SEPOLIA);
  assert.equal(shape.transaction.to, CHAINS[BASE_SEPOLIA].usdc);
  assert.notEqual(CHAINS[BASE_SEPOLIA].usdc.toLowerCase(), CHAINS[BASE_MAINNET].usdc.toLowerCase());
});

test('native moves pay the recipient directly, as whole wei', () => {
  const shape = buildBaseTransfer({ chain_id: BASE_SEPOLIA, asset: 'native', to: RECIPIENT, amount_units: '10000000000000000' });
  assert.equal(shape.transaction.to, RECIPIENT);
  assert.equal(shape.transaction.data, '0x');
  assert.equal(shape.transaction.value, `0x${(10_000_000_000_000_000n).toString(16)}`);
});

test('a transfer over the cap builds nothing', () => {
  assert.throws(
    () => buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'usdc', to: RECIPIENT, amount_units: (SEND_USDC_CAP + 1n).toString() }),
    /over the cap/,
  );
});

test('only the two Base networks are served, and only a real address and amount', () => {
  assert.throws(() => buildBaseTransfer({ chain_id: 1, asset: 'usdc', to: RECIPIENT, amount_units: '1' }), /Base mainnet and Base Sepolia/);
  assert.throws(() => buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'usdc', to: '0xnope', amount_units: '1' }), /Invalid recipient/);
  assert.throws(() => buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'dai', to: RECIPIENT, amount_units: '1' }), /Invalid asset/);
  assert.throws(() => buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'usdc', to: RECIPIENT, amount_units: '0' }), /Invalid amount/);
  assert.throws(() => buildBaseTransfer({ chain_id: BASE_MAINNET, asset: 'usdc', to: RECIPIENT, amount_units: '1.5' }), /Invalid amount/);
});
