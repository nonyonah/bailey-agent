/**
 * End-to-end check of the card vault against Agentcard's sandbox store.
 *
 * It issues a sandbox card for the store's own total, types it into the store's
 * card form through the same injectCard pass the Jumia checkout uses, submits,
 * and prints the vault's verdict. Sandbox credentials only: the card is a test
 * card, the store runs Stripe test mode, and no real money moves. The card
 * number is never printed.
 *
 *   COMMERCE_CARD_VAULT=agentcard node scripts/card-smoke.ts
 */
import path from 'node:path';
import { PlaywrightProvider } from '../src/browser/session.ts';
import { payByCard } from '../src/payments/cardcheckout.ts';
import { parseMoney } from '../src/core/money.ts';
import { vaultFromEnv } from '../src/payments/vault.ts';
import type { StoredOrder } from '../src/core/store.ts';

const STORE = 'shop.agentcard.sh';
/** The store's checkout renders from its own origin once the app hydrates. */
const STORE_HOSTS = [STORE, 'legacy.agentcard.sh'];
const vault = vaultFromEnv(process.env);
if (!vault.enabled) {
  console.error(JSON.stringify({ ok: false, error: 'the card vault is off; set COMMERCE_CARD_VAULT and its credentials' }));
  process.exit(1);
}

const total = parseMoney('5.83', 'USD');
const order = {
  id: `smoke-${Date.now()}`,
  merchant: 'agentcard-sandbox',
  title: 'Agentcard sandbox order',
  total,
  maxSpend: parseMoney('10.00', 'USD'),
  approval: { challengeId: 'smoke', verifiedAt: new Date().toISOString(), termsHash: 'smoke' },
} as unknown as StoredOrder;

const provider = new PlaywrightProvider({
  auditDir: path.join(process.cwd(), 'local', 'card-smoke-audit'),
  headless: true,
});

const result = await provider.run(
  { userId: 'smoke', city: 'Lagos', device: 'desktop', allowlist: STORE_HOSTS },
  async (run) => {
    await run.open(`https://${STORE}`);
    const buy = run.page.getByRole('button', { name: /buy now/i }).first();
    await buy.waitFor({ state: 'visible', timeout: 20_000 });
    await buy.click();
    // The shelf hands over to the checkout view; wait for the card form itself.
    await run.page.locator('input[autocomplete="cc-number"]').waitFor({ state: 'visible', timeout: 30_000 });
    const checkout = await payByCard({
      run,
      vault,
      order,
      domain: STORE,
      submit: async () => {
        await run.page.getByRole('button', { name: /^pay /i }).first().click();
        await run.page.waitForTimeout(4_000);
      },
    });
    return { ...checkout, landed_on: run.page.url() };
  },
);

console.log(JSON.stringify({ ok: result.kind !== 'failed', vault: vault.id, ...result }, null, 1));
