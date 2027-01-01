/**
 * The must-pass checkout smoke, run by hand or from a scheduler.
 *
 *   node scripts/checkouts-smoke.ts
 *
 * Drives flows 1–5 (Crossmint card, Viva card on Nomba, Genesis handoff,
 * Konga cart handoff, Viva bank transfer) up to the point just before any
 * charge, prints the JSON report and exits 1 when any flow failed. A flow that
 * cannot run here — a missing vault key, a signed-out Konga session — is
 * reported as skipped with the reason instead of failing.
 *
 * Environment:
 *   COMMERCE_SMOKE_USER_REF       the dedicated test account's user_ref whose
 *                                 Crossmint card and Konga session the smoke
 *                                 uses; without it the flows that need an
 *                                 account are skipped (never defaulted)
 *   COMMERCE_SMOKE_CITY           default Lagos
 *   COMMERCE_SMOKE_CROSSMINT_URL  the global store product (default: the mug)
 *   COMMERCE_SMOKE_VIVA_BRANCH    comma-separated Viva branches to try in order
 *                                 (default: Ikeja, Lekki, Ota, Ilorin, Ibadan, Enugu)
 *   COMMERCE_SMOKE_GENESIS_BRANCH default cinema:genesis:lekki-purple
 *   COMMERCE_SMOKE_KONGA_ITEM     default SMOKE_DEFAULTS.kongaItemId
 *   COMMERCE_SMOKE_GUEST_NAME / _EMAIL / _PHONE   the guest the quotes use
 */
import { loadRuntimeConfig } from '../src/config.ts';
import { formatSmokeReport, runCheckoutsSmoke, smokeConfigFromEnv } from '../src/jobs/smoke.ts';

const config = loadRuntimeConfig();
const report = await runCheckoutsSmoke({
  registry: config.registry,
  store: config.store,
  userSalt: config.userSalt,
  vault: config.vault,
  provider: config.provider,
  config: smokeConfigFromEnv(process.env),
});
console.log(JSON.stringify(report, null, 2));
console.error(formatSmokeReport(report));
await config.store.close();
process.exit(report.ok ? 0 : 1);
