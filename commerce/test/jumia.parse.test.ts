import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jumiaProductId, parseNaira } from '../src/merchants/jumia/price.ts';
import { jumiaItemId, jumiaUrlFromItemId } from '../src/merchants/jumia/adapter.ts';
import { parseMoney, formatMoney } from '../src/core/money.ts';

describe('naira text', async () => {
  it('reads the ways a Nigerian store prints a price', async () => {
    assert.equal(parseNaira('₦ 5,200.00'), '5200.00');
    assert.equal(parseNaira('₦12,000.50'), '12000.50');
    assert.equal(parseNaira('22500'), '22500.00');
    assert.equal(parseNaira('₦ 1,500'), '1500.00');
    assert.equal(parseNaira(' NGN 900.5 '), '900.50');
  });

  it('refuses text that is not an amount', async () => {
    for (const raw of ['', 'free', '₦', '1.234', '-20', '12,34,.00', '0.00', '1,23,456.00']) {
      assert.throws(() => parseNaira(raw), RangeError, raw);
    }
  });

  it('lands in the same exact units the ledger uses', async () => {
    assert.deepEqual(parseMoney(parseNaira('₦ 5,200.00'), 'NGN'), { currency: 'NGN', units: 520_000 });
    assert.equal(formatMoney(parseMoney(parseNaira('₦ 5,200.00'), 'NGN')), '5200.00');
  });
});

describe('product identity', async () => {
  const host = 'jumia.com.ng';
  const url = 'https://www.jumia.com.ng/generic-notebook-a5-418991663.html';

  it('reads the sku from the store url', async () => {
    assert.equal(jumiaProductId(url, host), '418991663');
  });

  it('refuses a url that is not the store or carries no sku', async () => {
    assert.throws(() => jumiaProductId('https://evil.example/generic-notebook-418991663.html', host), /merchant host/);
    assert.throws(() => jumiaProductId('https://www.jumia.com.ng/catalog/?q=x', host), /no sku/);
    assert.throws(() => jumiaProductId('not a url', host), /no sku/);
  });

  it('round trips an item id without trusting it', async () => {
    const id = jumiaItemId(url);
    assert.match(id, /^jumia:[A-Za-z0-9_-]+$/);
    assert.equal(jumiaUrlFromItemId(id, host), url);
    assert.throws(() => jumiaUrlFromItemId('jumia:bm90LWEtdXJs', host), /no sku|merchant host/);
    assert.throws(() => jumiaUrlFromItemId('ord_123', host), /unknown item id/);
    assert.throws(
      () => jumiaUrlFromItemId(jumiaItemId('https://evil.example/generic-notebook-418991663.html'), host),
      /merchant host/,
    );
  });
});
