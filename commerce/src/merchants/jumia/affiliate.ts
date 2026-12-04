/**
 * JForce commission goes through Adjust.
 *
 * A JForce short link on `jmia.io` resolves to `aal4.adj.st`, which 302s to the
 * product page carrying the affiliate's tracker. The short code itself holds the
 * campaign, so this module works from the resolved form: the tracker token and
 * campaign name are read off `adjust_t`/`adjust_campaign`, and any target can be
 * substituted through `adjust_redirect`.
 *
 * Only the link a person is shown goes through the tracker. The adapter still
 * opens the product URL itself, so reading a price never takes the redirect hop.
 */
import { CommerceError } from '../../core/errors.ts';

const ADJUST_HOSTS = ['adj.st'];
const ALLOWED = [/(^|\.)jumia\.com\.ng$/i, /(^|\.)jumia\.ng$/i];
const DEFAULT_HOST = 'aal4.adj.st';
const COUNTRY = 'ng';

export interface AffiliateConfig {
  /** Adjust tracker token, `adjust_t` on a JForce link. */
  readonly tracker: string;
  /** Adjust campaign name, `adjust_campaign` on a JForce link. */
  readonly campaign: string;
  /** Click label JForce states as `adj_label` on the destination, when it gives one. */
  readonly label?: string;
  readonly host?: string;
}

function hostOf(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isJumiaHost(host: string): boolean {
  return ALLOWED.some((pattern) => pattern.test(host));
}

/** True for a product page we are willing to wrap; false for anything else. */
export function isAffiliableUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && isJumiaHost(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Reads the tracker and campaign out of a resolved JForce link.
 *
 * The `jmia.io` short form cannot be read without following it; resolve the
 * short link first and pass what it redirects to.
 */
export function parseJForceLink(link: string): AffiliateConfig | null {
  const host = hostOf(link);
  if (!host || !ADJUST_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const tracker = url.searchParams.get('adjust_t') ?? '';
  const campaign = url.searchParams.get('adjust_campaign') ?? '';
  if (!tracker || !campaign) return null;
  const redirect = url.searchParams.get('adjust_redirect') ?? '';
  let label: string | undefined;
  try {
    const target = new URL(redirect);
    const adjLabel = target.searchParams.get('adj_label');
    if (adjLabel) label = adjLabel;
  } catch {
    label = undefined;
  }
  return { tracker, campaign, ...(label ? { label } : {}), host };
}

/** The tracker and campaign an operator configured, or null when they configured none. */
export function jforceFromEnv(env: NodeJS.ProcessEnv = process.env): AffiliateConfig | null {
  const fromLink = env.JUMIA_AFFILIATE_LINK ? parseJForceLink(env.JUMIA_AFFILIATE_LINK) : null;
  if (fromLink) return fromLink;
  const tracker = env.JUMIA_AFFILIATE_TRACKER ?? '';
  const campaign = env.JUMIA_AFFILIATE_CAMPAIGN ?? '';
  if (!tracker || !campaign) return null;
  const label = env.JUMIA_AFFILIATE_LABEL;
  return { tracker, campaign, ...(label ? { label } : {}) };
}

/**
 * Wraps a product page in the JForce tracker for exactly that page.
 *
 * What the person sees is Jumia's own product page with the campaign's
 * parameters on it; the tracker records the click before the redirect.
 */
export function affiliateLink(destination: string, config: AffiliateConfig): string {
  if (!isAffiliableUrl(destination)) {
    throw new CommerceError('invalid_input', 'an affiliate link must point at a Jumia product page over https', {
      destination: destination.slice(0, 120),
    });
  }
  const target = new URL(destination);
  target.searchParams.set('utm_source', 'JFORCE');
  target.searchParams.set('utm_medium', 'JF_Affiliate');
  target.searchParams.set('utm_campaign', config.campaign);
  if (config.label) target.searchParams.set('adj_label', config.label);

  const link = new URL(`https://${config.host ?? DEFAULT_HOST}/${COUNTRY}`);
  link.searchParams.set('adjust_t', config.tracker);
  link.searchParams.set('adjust_campaign', config.campaign);
  link.searchParams.set('adjust_redirect', target.toString());
  return link.toString();
}
