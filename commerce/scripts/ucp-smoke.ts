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
import { discoverUcp, minorToAmount, UcpMerchant } from '../src/merchants/ucp/client.ts';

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

interface UcpProduct {
  id?: string;
  title?: string;
  url?: string;
  price_range?: { min?: { amount: number; currency: string } };
  variants?: { id?: string; price?: { amount: number; currency: string }; availability?: { available?: boolean } }[];
}

const found = (await store.search(query, { country: 'NG', currency: 'NGN' })) as { products?: UcpProduct[] };
const products = found?.products ?? [];
console.log(`search "${query}": ${products.length} result(s)`);
for (const product of products.slice(0, 5)) {
  const price = product.price_range?.min;
  const variant = product.variants?.[0];
  const shown = price ? `${minorToAmount(price)} ${price.currency}` : 'price at checkout';
  const stock = variant?.availability?.available === false ? 'out of stock' : 'in stock';
  console.log(`  ${product.title ?? product.id} — ${shown} — ${stock}`);
}

// A checkout prices the order and says what the store still needs — an address,
// a payment instrument — without placing anything. Real state, no order.
if (process.argv.includes('--checkout')) {
  const variant = products[0]?.variants?.[0]?.id;
  if (!variant) {
    console.log('no variant to price');
    process.exit(0);
  }
  const checkout = await store.checkout({ items: [{ id: variant, quantity: 1 }], email: 'shopper.demo@gmail.com' });
  console.log(`checkout ${checkout.status ?? '?'} ${String(checkout.id ?? '').slice(0, 48)}`);
  for (const [name, money] of Object.entries(checkout.totals ?? {})) {
    console.log(`  ${name}: ${minorToAmount(money)} ${money.currency}`);
  }
  for (const message of checkout.messages ?? []) console.log(`  needs: ${message.code} — ${message.content ?? ''}`);
}

// A cart is real state on the store but places no order, and it expires on its
// own, so it is safe to prove the next step with. Off unless asked for.
if (process.argv.includes('--cart')) {
  const variant = products[0]?.variants?.[0]?.id;
  if (!variant) {
    console.log('no variant to put in a cart');
    process.exit(0);
  }
  const cart = (await store.cart([{ id: variant, quantity: 1 }])) as { id?: string; currency?: string; line_items?: unknown[]; continue_url?: string };
  console.log(`cart ${cart.id}: ${cart.line_items?.length ?? 0} line(s) in ${cart.currency ?? '?'}`);
  console.log(`continue at ${cart.continue_url ?? '(no link)'}`);
}
