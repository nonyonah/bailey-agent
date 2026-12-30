import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPlaceholderHost, loadRuntimeConfig } from '../src/config.ts';

let directory: string | null = null;
let configs: Array<{ store: { close(): void } }> = [];

async function dir(): Promise<string> {
  directory ??= await mkdtemp(path.join(tmpdir(), 'commerce-config-'));
  return directory;
}

async function env(overrides: Record<string, string | undefined> = {}): Promise<Record<string, string>> {
  const root = await dir();
  return {
    COMMERCE_DB: path.join(root, 'commerce.db'),
    COMMERCE_USER_SALT: 'a'.repeat(32),
    COMMERCE_APPROVAL_SECRET: 'b'.repeat(40),
    COMMERCE_REVIEW_BASE_URL: 'https://review.example.test/approve',
    COMMERCE_SESSION_KEY: randomBytes(32).toString('base64'),
    ...overrides,
  } as Record<string, string>;
}

function boot(values: Record<string, string>) {
  const config = loadRuntimeConfig(values as NodeJS.ProcessEnv);
  configs.push(config);
  return config;
}

after(async () => {
  for (const config of configs) await config.store.close();
  configs = [];
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('runtime config', async () => {
  it('refuses to boot without the material it cannot invent', async () => {
    const cases: Array<[string, Record<string, string | undefined>]> = [
      ['COMMERCE_DB', { COMMERCE_DB: undefined }],
      ['absolute', { COMMERCE_DB: 'commerce.db' }],
      ['COMMERCE_USER_SALT', { COMMERCE_USER_SALT: 'short' }],
      ['COMMERCE_APPROVAL_SECRET', { COMMERCE_APPROVAL_SECRET: 'short' }],
      ['https', { COMMERCE_REVIEW_BASE_URL: 'http://review.example.test/approve' }],
      ['COMMERCE_SESSION_KEY', { COMMERCE_SESSION_KEY: undefined }],
    ];
    for (const [expected, override] of cases) {
      const values = await env(override);
      assert.throws(() => loadRuntimeConfig(values as NodeJS.ProcessEnv), new RegExp(expected), expected);
    }
  });

  it('refuses spend caps that are out of order, before any order exists', async () => {
    const values = await env({ COMMERCE_CAP_PER_ORDER: '300000.00', COMMERCE_CAP_DAILY: '200000.00' });
    assert.throws(() => loadRuntimeConfig(values as NodeJS.ProcessEnv), /spend caps are unusable/);
  });

  it('builds the same system for the api and the worker', async () => {
    const config = boot(await env());
    assert.deepEqual(config.registry.list().map((adapter) => adapter.id), ['konga', 'cinema']);
    assert.equal(config.caps.perOrder.units, 5_000_000);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8787);
    assert.equal(config.affiliate, null);
    // Nothing local may be opened in a browser unless the operator asks for it.
    assert.equal(config.registry.get('konga').allowlist.length > 0, true);
    // Konga takes payment on its own checkout: the cart is filled for the person
    // and they log in and pay there.
    assert.deepEqual(config.registry.get('konga').rails, ['bank_transfer']);
    assert.deepEqual(config.registry.get('konga').modes, ['handoff']);
  });

  it('keeps Jumia out of the registry until the operator turns it on', async () => {
    const off = boot(await env());
    assert.equal(off.registry.has('jumia'), false);
    const on = boot(await env({ JUMIA_ENABLED: 'true' }));
    assert.deepEqual(on.registry.list().map((adapter) => adapter.id), ['jumia', 'konga', 'cinema']);
    assert.equal(on.registry.get('jumia').allowlist.length > 0, true);
  });

  it('registers the Shopify Global Catalog beside Channel3 when Crossmint is configured', async () => {
    const config = boot(
      await env({
        CROSSMINT_SERVER_API_KEY: 'sk_test_123',
        CHANNEL3_API_KEY: 'ch3_test_key',
        RAILWAY_PUBLIC_DOMAIN: 'bailey.example.test',
      }),
    );
    const ids = config.registry.list().map((adapter) => adapter.id);
    assert.ok(ids.includes('channel3'));
    assert.ok(ids.includes('shopify'));
    assert.ok(ids.includes('crossmint'));
    // Without a public origin the agent profile cannot be fetched, so the catalog stays off.
    const local = boot(await env({ CROSSMINT_SERVER_API_KEY: 'sk_test_123', CHANNEL3_API_KEY: 'ch3_test_key' }));
    assert.equal(local.registry.has('shopify'), false);
  });

  it('runs on Base alone until the operator turns Solana on', async () => {
    const baseOnly = boot(await env());
    assert.equal(baseOnly.stocks.solanaEnabled, false);
    const withSolana = boot(await env({ COMMERCE_SOLANA_ENABLED: 'true' }));
    assert.equal(withSolana.stocks.solanaEnabled, true);
  });

  it('reads the JForce tracker when the operator gives one', async () => {
    const config = boot(await env({
      JUMIA_AFFILIATE_LINK:
        'https://aal4.adj.st/ng?adjust_t=1hao9f64_1heefw7z&adjust_campaign=JF_Affiliate_NG' +
        '&adjust_redirect=https%3A%2F%2Fwww.jumia.com.ng%2F',
    }));
    assert.equal(config.affiliate?.tracker, '1hao9f64_1heefw7z');
    assert.equal(config.affiliate?.campaign, 'JF_Affiliate_NG');
  });

  it('points an approval link at the service own origin rather than a placeholder', async () => {
    const healed = boot(await env({ COMMERCE_REVIEW_BASE_URL: 'https://review.example.com', RENDER_EXTERNAL_URL: 'https://bailey-agent.onrender.com' }));
    assert.equal(healed.reviewBaseUrl, 'https://bailey-agent.onrender.com');

    const unstated = boot(await env({ COMMERCE_REVIEW_BASE_URL: undefined, RENDER_EXTERNAL_URL: 'https://bailey-agent.onrender.com' }));
    assert.equal(unstated.reviewBaseUrl, 'https://bailey-agent.onrender.com');

    const railway = boot(await env({ COMMERCE_REVIEW_BASE_URL: undefined, RAILWAY_PUBLIC_DOMAIN: 'bailey-commerce-production.up.railway.app' }));
    assert.equal(railway.reviewBaseUrl, 'https://bailey-commerce-production.up.railway.app');

    // A base that already names the page would answer /approve/approve.
    const doubled = boot(await env({ COMMERCE_REVIEW_BASE_URL: 'https://review.bailey.test/approve' }));
    assert.equal(doubled.reviewBaseUrl, 'https://review.bailey.test');

    // A host that states neither still refuses to boot with no review site at all.
    const missing = await env({ COMMERCE_REVIEW_BASE_URL: undefined });
    assert.throws(() => loadRuntimeConfig(missing as NodeJS.ProcessEnv), /COMMERCE_REVIEW_BASE_URL is required/);
  });

  it('builds every link and the passkey domain from PUBLIC_BASE_URL over the host', async () => {
    const stated = boot(await env({
      PUBLIC_BASE_URL: 'https://bailey.riftlabs.xyz/',
      COMMERCE_REVIEW_BASE_URL: 'https://review.example.com',
      RAILWAY_PUBLIC_DOMAIN: 'bailey-commerce-production.up.railway.app',
    }));
    assert.equal(stated.reviewBaseUrl, 'https://bailey.riftlabs.xyz');

    // A placeholder public base is ignored in favour of the host's own origin.
    const placeholder = boot(await env({
      PUBLIC_BASE_URL: 'http://localhost:8787',
      COMMERCE_REVIEW_BASE_URL: undefined,
      RAILWAY_PUBLIC_DOMAIN: 'bailey-commerce-production.up.railway.app',
    }));
    assert.equal(placeholder.reviewBaseUrl, 'https://bailey-commerce-production.up.railway.app');

    // The public base must still be https: an approval link over http leaks it.
    const insecure = await env({ COMMERCE_REVIEW_BASE_URL: undefined, PUBLIC_BASE_URL: 'http://bailey.riftlabs.xyz' });
    assert.throws(() => loadRuntimeConfig(insecure as NodeJS.ProcessEnv), /must be https/);
  });

  it('reads a scheme-less placeholder host as a placeholder, not a real one', async () => {
    assert.equal(isPlaceholderHost('localhost:8787'), true, 'a bare localhost:port is not a real host');
    assert.equal(isPlaceholderHost('localhost'), true);
    assert.equal(isPlaceholderHost('127.0.0.1:3000'), true);
    assert.equal(isPlaceholderHost('example.com'), true);
    assert.equal(isPlaceholderHost('http://localhost:8787'), true);
    assert.equal(isPlaceholderHost('bailey.riftlabs.xyz'), false);
    assert.equal(isPlaceholderHost('https://bailey.riftlabs.xyz'), false);
    // A scheme-less placeholder PUBLIC_BASE_URL is skipped for the host's own origin.
    const placeholder = boot(await env({
      PUBLIC_BASE_URL: 'localhost:8787',
      COMMERCE_REVIEW_BASE_URL: undefined,
      RAILWAY_PUBLIC_DOMAIN: 'bailey-commerce-production.up.railway.app',
    }));
    assert.equal(placeholder.reviewBaseUrl, 'https://bailey-commerce-production.up.railway.app');
  });
});
