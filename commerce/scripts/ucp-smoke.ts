/**
 * One real store, through the UCP client, with nothing mocked.
 *
 * A store that speaks the protocol should answer a search without a browser, so
 * this is the check that the client is written against the real thing and not
 * only against the fixture: discover the profile, list what the store offers,
 * then search and print the first results.
 *
 *   node --experimental-strip-types --no-warnings scripts/ucp-smoke.ts https://www.supermart.ng "milk"
 */
import { discoverUcp, UcpMerchant } from '../src/merchants/ucp/client.ts';

const origin = process.argv[2] ?? 'https://www.supermart.ng';
const query = process.argv[3] ?? 'milk';

const profile = await discoverUcp(origin);
if (!profile) {
  console.log(`${origin} publishes no UCP profile, so it would go through the browser`);
  process.exit(0);
}
console.log(`profile ${profile.version} at ${profile.endpoint}`);
console.log(`services: ${profile.services.join(', ')}`);
console.log(`capabilities: ${profile.capabilities.join(', ')}`);

const store = new UcpMerchant({
  profile,
  agentProfile: process.env.COMMERCE_AGENT_PROFILE ?? 'https://bailey.riftlabs.xyz/.well-known/agent.json',
});
const tools = await store.tools();
console.log(`tools: ${tools.map((tool) => tool.name).join(', ')}`);

const found = (await store.search(query, { country: 'NG', currency: 'NGN' })) as {
  products?: { id?: string; title?: string; price?: { amount?: number; currency?: string } }[];
};
const products = found?.products ?? [];
console.log(`search "${query}": ${products.length} result(s)`);
for (const product of products.slice(0, 5)) {
  const price = product.price
    ? `${(product.price.amount ?? 0) / 100} ${product.price.currency ?? ''}`.trim()
    : 'no price';
  console.log(`  ${product.title ?? product.id} — ${price}`);
}
