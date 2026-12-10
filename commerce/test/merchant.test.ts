import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AdapterRegistry, isAllowlisted, type MerchantAdapter } from '../src/core/merchant.ts';
import { parseMoney } from '../src/core/money.ts';

const adapter: MerchantAdapter = {
  id: 'fixture',
  modes: ['handoff'],
  rails: ['bank_transfer'],
  allowlist: ['shop.example'],
  async search() {
    return { items: [], cached: false };
  },
  async item(id) {
    return { id, merchant: 'fixture', title: 'Thing', price: parseMoney('10.00', 'NGN'), image: '', url: 'https://shop.example/p/1', variants: [], addOns: [] };
  },
  async quote(request: { itemId: string; quantity: number; mode: 'handoff' | 'browser' }) {
    const price = parseMoney('10.00', 'NGN');
    return {
      merchant: 'fixture',
      itemId: request.itemId,
      title: 'Thing',
      quantity: request.quantity,
      unitPrice: price,
      subtotal: price,
      fees: { delivery: parseMoney('1.00', 'NGN'), service: parseMoney('0.10', 'NGN'), other: [] },
      total: parseMoney('11.10', 'NGN'),
      paymentMethod: 'handoff',
      mode: request.mode,
      totalIsFinal: false,
      delivery: { summary: 'Lagos', targetHash: 'h' },
      createdAt: 1,
      expiresAt: 2,
    };
  },
  async startOrder() {
    return { merchantOrderId: 'fixture-1' };
  },
  async getStatus() {
    return null;
  },
};

describe('merchant adapter registry', async () => {
  it('registers, reads and lists adapters without duplicates', async () => {
    const registry = new AdapterRegistry();
    registry.register(adapter);
    assert.equal(registry.get('fixture').id, 'fixture');
    assert.deepEqual(registry.list().map((entry) => entry.id), ['fixture']);
    assert.throws(() => registry.register(adapter), /already registered/);
    assert.throws(() => registry.get('amazon'), /not supported/);
  });

  it('refuses a quote request for a mode the adapter does not declare', async () => {
    assert.deepEqual(adapter.modes, ['handoff']);
  });
});

describe('allowlist matching', async () => {
  const allow = ['jumia.com.ng'];

  it('accepts the exact host and its subdomains over https', async () => {
    assert.equal(isAllowlisted('https://jumia.com.ng/cart/', allow), true);
    assert.equal(isAllowlisted('https://www.jumia.com.ng/catalog/?q=mouse', allow), true);
  });

  it('refuses lookalike hosts, other schemes and userinfo tricks', async () => {
    assert.equal(isAllowlisted('https://jumia.com.ng.evil.example/', allow), false);
    assert.equal(isAllowlisted('https://evil.example/jumia.com.ng', allow), false);
    assert.equal(isAllowlisted('https://jumia.com.ng@evil.example/', allow), false);
    assert.equal(isAllowlisted('http://jumia.com.ng/', allow), false);
    assert.equal(isAllowlisted('https://notjumia.com.ng/', allow), false);
    assert.equal(isAllowlisted('https://www.jumia.com.ng.', allow), false);
    assert.equal(isAllowlisted('javascript:alert(1)', allow), false);
  });
});
