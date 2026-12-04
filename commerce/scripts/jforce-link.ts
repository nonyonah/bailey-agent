/**
 * Prints the JForce link for one product page, so a person can click it and check
 * the click lands in the dashboard before trusting the numbers.
 *
 *   node scripts/jforce-link.ts https://www.jumia.com.ng/<slug>-<sku>.html
 *   node scripts/jforce-link.ts <product-url> --from https://aal4.adj.st/ng?adjust_t=…&adjust_campaign=…
 *
 * The tracker comes from JUMIA_AFFILIATE_LINK (a resolved JForce link),
 * JUMIA_AFFILIATE_TRACKER with JUMIA_AFFILIATE_CAMPAIGN, or --from. It writes the
 * link to stdout and nothing else: no request is made to Jumia.
 */
import { affiliateLink, jforceFromEnv, parseJForceLink } from '../src/merchants/jumia/affiliate.ts';

function main(argv: string[]): never {
  const productUrl = argv.find((value) => !value.startsWith('--') && /^https?:/.test(value)) ?? '';
  const fromIndex = argv.indexOf('--from');
  const from = fromIndex >= 0 ? (argv[fromIndex + 1] ?? '') : '';

  if (!productUrl) {
    process.stderr.write('usage: node scripts/jforce-link.ts <product-url> [--from <resolved jforce link>]\n');
    process.exit(2);
  }
  const config = from ? parseJForceLink(from) : jforceFromEnv();
  if (!config) {
    process.stderr.write(
      from
        ? 'that --from link states no tracker and campaign; paste the link a jmia.io short code resolves to\n'
        : 'set JUMIA_AFFILIATE_LINK, or JUMIA_AFFILIATE_TRACKER with JUMIA_AFFILIATE_CAMPAIGN\n',
    );
    process.exit(2);
  }

  let link: string;
  try {
    link = affiliateLink(productUrl, config);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  process.stdout.write(`${link}\n`);
  process.exit(0);
}

main(process.argv.slice(2));
