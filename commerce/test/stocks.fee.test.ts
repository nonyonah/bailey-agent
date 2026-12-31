import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installmentFeePreview } from '../src/stocks/plans.ts';
import { moneyFromUnits } from '../src/core/money.ts';

describe('installment debit preview', () => {
  it('shows the 40 bps provider fee beside a 2 USDC debit, not added to it', () => {
    const preview = installmentFeePreview(moneyFromUnits(200, 'USD').units);
    assert.equal(preview.debit, '2.00');
    assert.equal(preview.provider_fee_bps, 40);
    assert.equal(preview.provider_fee, '0.008');
    assert.equal(preview.installments, 52);
    assert.equal(preview.provider_fee_over_installments, '0.416');
  });
});
