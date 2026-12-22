/**
 * Does opencommerce answer, and what does it cost?
 *
 * It runs the real adapter against the live Agentcard API with the same client id
 * and secret the vault uses, so the answer is the shape a person would get rather
 * than a fixture. It searches, picks the first product and prices the cart the
 * store built. It never confirms, so no order is placed and no card is charged.
 *
 *   node scripts/opencommerce-smoke.ts
 *   node scripts/opencommerce-smoke.ts "a flight from Lagos to London in January"
 *
 * The credential is read from the environment and never printed.
 */
import { OpencommerceAdapter } from '../src/merchants/opencommerce/adapter.ts';
import { OpencommerceClient } from '../src/merchants/opencommerce/client.ts';

const query = process.argv.slice(2).join(' ').trim() || 'two packs of AA batteries';
const clientId = (process.env.AGENTCARD_CLIENT_ID ?? '').trim();
const clientSecret = (process.env.AGENTCARD_CLIENT_SECRET ?? '').trim();

if (clientId === '' || clientSecret === '') {
  console.error('set AGENTCARD_CLIENT_ID and AGENTCARD_CLIENT_SECRET first; they are the vault keys');
  process.exit(2);
}

const adapter = new OpencommerceAdapter({
  client: new OpencommerceClient({
    clientId,
    clientSecret,
    ...(process.env.OPENCOMMERCE_BASE_URL ? { baseUrl: process.env.OPENCOMMERCE_BASE_URL } : {}),
  }),
});

const context = { userId: 'opencommerce-smoke', city: 'Austin', device: 'desktop' as const };
const started = Date.now();

try {
  const found = await adapter.search({ query, limit: 5 }, context);
  const searched = Date.now();
  console.log(JSON.stringify({
    stage: 'search',
    query,
    ms: searched - started,
    items: found.items.map((item) => ({
      id: item.id,
      title: item.title,
      price: `${item.price.units / 100} ${item.price.currency}`,
      url: item.url,
    })),
  }, null, 2));

  const first = found.items[0];
  if (first === undefined) throw new Error('the search returned nothing to price');

  // A seat is not a parcel: the airline asks who is flying, one question at a time,
  // and prices nothing until it knows. The traveler below is a fixture, not a person.
  const isSeat = /→|flight|airline/i.test(first.title);
  const terms = await adapter.quote(
    {
      itemId: first.id,
      quantity: 1,
      mode: 'handoff',
      delivery: { type: 'address', address: { name: 'Smoke Test', phone: '+2348012345678', street: '1 Main St', city: 'Lagos', state: 'Lagos' } },
      ...(isSeat
        ? { traveler: { name: 'Smoke Test', dateOfBirth: '1990-05-12', gender: 'm' as const, email: 'smoke@example.com', phone: '+2348012345678' } }
        : {}),
    },
    context,
  );
  console.log(JSON.stringify({
    stage: 'quote',
    ms: Date.now() - searched,
    title: terms.title,
    subtotal: `${terms.subtotal.units / 100} ${terms.subtotal.currency}`,
    service_fee: `${terms.fees.service.units / 100} ${terms.fees.service.currency}`,
    total: `${terms.total.units / 100} ${terms.total.currency}`,
    total_is_final: terms.totalIsFinal,
    mode: terms.mode,
    payment: terms.paymentMethod,
    lines: (terms.lines ?? []).map((line) => `${line.quantity} x ${line.title}`),
  }, null, 2));
  console.log(JSON.stringify({ stage: 'done', total_ms: Date.now() - started, confirmed: false }, null, 2));
} catch (error) {
  console.log(JSON.stringify({
    stage: 'failed',
    ms: Date.now() - started,
    code: error instanceof Error && 'code' in error ? (error as { code?: string }).code : undefined,
    message: error instanceof Error ? error.message : String(error),
    details: error instanceof Error && 'details' in error ? (error as { details?: unknown }).details : undefined,
    // The store's own words, which is usually the whole answer.
    reply: error instanceof Error ? error.message : undefined,
  }, null, 2));
  process.exit(1);
}
