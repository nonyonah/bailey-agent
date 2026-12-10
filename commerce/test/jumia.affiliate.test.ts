import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import {
  affiliateLink,
  isAffiliableUrl,
  jforceFromEnv,
  parseJForceLink,
  type AffiliateConfig,
} from '../src/merchants/jumia/affiliate.ts';
import { JumiaAdapter } from '../src/merchants/jumia/adapter.ts';
import { PlaywrightProvider, SessionStore } from '../src/browser/session.ts';
import { MemorySearchCache } from '../src/core/merchant.ts';
import { startStore, type FakeStore } from './fixtures/store.ts';

/** What `jmia.io/jdOjE1p` resolved to, verbatim from the redirect chain. */
const RESOLVED =
  'https://aal4.adj.st/ng/catalogcategory/android-phones?adjust_t=1hao9f64_1heefw7z' +
  '&adjust_campaign=JF_Affiliate_NG' +
  '&adjust_deeplink=jumia%3A%2F%2Fng%2Fcatalogcategory%2Fandroid-phones%3Fadj_label%3Dcasid%2A6ffe9a8c%5Etype%2Ajforce' +
  '&adjust_redirect=https%3A%2F%2Fwww.jumia.com.ng%2Fandroid-phones%2F%3Futm_source%3DJFORCE' +
  '%26utm_medium%3DJF_Affiliate%26utm_campaign%3DJF_Affiliate_NG%26adj_label%3Dcasid%2A6ffe9a8c%5Etype%2Ajforce';

const PRODUCT = 'https://www.jumia.com.ng/generic-notebook-a5-123456789.html';
const config: AffiliateConfig = { tracker: '1hao9f64_1heefw7z', campaign: 'JF_Affiliate_NG', label: 'casid*6ffe9a8c^type*jforce' };

describe('jforce links', async () => {
  it('reads the tracker, campaign and label off the resolved link', async () => {
    assert.deepEqual(parseJForceLink(RESOLVED), { ...config, host: 'aal4.adj.st' });
  });

  it('refuses what it cannot read: a short code, a stranger domain, a missing tracker', async () => {
    assert.equal(parseJForceLink('https://jmia.io/jdOjE1p'), null);
    assert.equal(parseJForceLink('https://example.com/ng?adjust_t=a_b&adjust_campaign=c'), null);
    assert.equal(parseJForceLink('https://aal4.adj.st/ng?adjust_campaign=JF_Affiliate_NG'), null);
    assert.equal(parseJForceLink('https://aal4.adj.st/ng?adjust_t=1hao9f64_1heefw7z'), null);
    assert.equal(parseJForceLink('not a url'), null);
  });

  it('wraps exactly the page it was given, and says who sent them', async () => {
    const link = affiliateLink(PRODUCT, config);
    const tracker = new URL(link);
    assert.equal(tracker.hostname, 'aal4.adj.st');
    assert.equal(tracker.pathname, '/ng');
    assert.equal(tracker.searchParams.get('adjust_t'), config.tracker);
    assert.equal(tracker.searchParams.get('adjust_campaign'), config.campaign);

    const redirect = new URL(tracker.searchParams.get('adjust_redirect') ?? '');
    assert.equal(redirect.origin, 'https://www.jumia.com.ng');
    assert.equal(redirect.pathname, '/generic-notebook-a5-123456789.html');
    assert.equal(redirect.searchParams.get('utm_source'), 'JFORCE');
    assert.equal(redirect.searchParams.get('utm_medium'), 'JF_Affiliate');
    assert.equal(redirect.searchParams.get('utm_campaign'), config.campaign);
    assert.equal(redirect.searchParams.get('adj_label'), config.label);
  });

  it('keeps a query the product page already had, and leaves the label out when there is none', async () => {
    const link = affiliateLink(`${PRODUCT}?ref=list`, { tracker: 'a_b', campaign: 'JF_Affiliate_NG' });
    const redirect = new URL(new URL(link).searchParams.get('adjust_redirect') ?? '');
    assert.equal(redirect.searchParams.get('ref'), 'list');
    assert.equal(redirect.searchParams.get('adj_label'), null);
  });

  it('refuses anything that is not a Jumia product page, a tracker included', async () => {
    for (const bad of ['http://www.jumia.com.ng/x.html', 'https://jumia.com.ng.evil.example/x.html', 'https://example.com/x', RESOLVED]) {
      assert.equal(isAffiliableUrl(bad), false, bad);
      assert.throws(
        () => affiliateLink(bad, config),
        (error: Error & { code?: string }) => error.code === 'invalid_input',
        bad,
      );
    }
    assert.equal(isAffiliableUrl(PRODUCT), true);
    assert.equal(isAffiliableUrl('https://www.jumia.ng/x.html'), true);
  });

  it('takes its config from the environment, as a link or as its parts', async () => {
    assert.equal(jforceFromEnv({}), null);
    assert.equal(jforceFromEnv({ JUMIA_AFFILIATE_TRACKER: 'a_b' }), null);
    assert.equal(jforceFromEnv({ JUMIA_AFFILIATE_LINK: RESOLVED })?.tracker, '1hao9f64_1heefw7z');
    assert.deepEqual(jforceFromEnv({ JUMIA_AFFILIATE_TRACKER: 'a_b', JUMIA_AFFILIATE_CAMPAIGN: 'c_d' }), { tracker: 'a_b', campaign: 'c_d' });
  });
});

describe('jumia search with the tracker configured', async () => {
  let store: FakeStore;
  let directory: string;
  let browser: Browser;
  let provider: PlaywrightProvider;

  const context = { userId: 'user-one', city: 'Lagos', device: 'desktop' as const, coordinates: { latitude: 6.5244, longitude: 3.3792 } };

  before(async () => {
    store = await startStore();
    directory = await mkdtemp(path.join(tmpdir(), 'commerce-affiliate-'));
    browser = await chromium.launch({ headless: true });
    provider = new PlaywrightProvider({
      launch: async () => browser,
      auditDir: path.join(directory, 'audit'),
      store: new SessionStore(path.join(directory, 'sessions'), randomBytes(32)),
      headless: true,
      allowLocalhttp: true,
    });
  });

  after(async () => {
    await browser.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('leaves a store it cannot vouch for plain, and still reads its prices', async () => {
    const jumia = new JumiaAdapter({
      provider,
      origin: store.origin,
      cache: new MemorySearchCache(),
      cacheTtlSeconds: 900,
      screenshotsDir: directory,
      affiliate: config,
    });
    const result = await jumia.search({ query: 'notebook', limit: 5 }, context);
    assert.equal(result.items.length, 1);
    const [item] = result.items;
    assert.ok(item);
    assert.equal(item.url.startsWith(store.origin), true);
    assert.deepEqual(item.price, { currency: 'NGN', units: 520_000 });
  });
});
