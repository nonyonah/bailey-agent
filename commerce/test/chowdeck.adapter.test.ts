/**
 * Chowdeck as a merchant, over a fake server.
 *
 * The responses here are the shapes the live server returned, trimmed: a vendor
 * carrying products, a cart with its own total, and a checkout that states a total
 * and a delivery fee. The one thing a fake cannot prove is that the live checkout
 * answers the same way — which is why ordering refuses until it does.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { ChowdeckAdapter, chowdeckItemId, parseChowdeckItemId } from '../src/merchants/chowdeck/adapter.ts';

let server: Server;
let endpoint: string;
let insufficientFunds = false;
let savedCard = false;
/** What the last prepare_checkout was asked for, so the choice can be asserted. */
let prepareArgs: Record<string, unknown> | null = null;
/** What the cart was asked to hold, so leftovers can be asserted. */
let cartArgs: Record<string, unknown> | null = null;
/** What confirm_checkout was asked for, so the fingerprint can be asserted. */
let confirmArgs: Record<string, unknown> | null = null;
/** Every search_products the adapter asked for, so the shop kinds can be asserted. */
let searchArgs: Array<Record<string, unknown>> = [];
/** The addresses the fake account holds, as saves add to them. */
let savedAddresses: Array<Record<string, unknown>> = [];
/** What resolve_address answers, so a named street can be saved. */
let resolved: Record<string, unknown> = {};
/** Answer a search with shop rows dressed as products, the way the live store did. */
let sentinelRows = false;
/** Answer get_vendor_catalog with nothing, so only the shop rows are left. */
let emptyCatalogue = false;

const context = { userId: 'user-hash-1', city: 'Lagos', device: 'desktop' as const };

function tool(result: unknown) {
  return { result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
}

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      // The client releases its session with a DELETE, which carries no body.
      if (request.method === 'DELETE') {
        response.writeHead(204);
        return response.end();
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const send = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_1' });
        response.end(JSON.stringify(body));
      };
      if (message.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202);
        return response.end();
      }
      const name = message.params?.name;
      const reply = (result: unknown) => send({ jsonrpc: '2.0', id: message.id, ...tool(result) });

      if (name === 'get_saved_addresses') {
        return reply({ status: 'success', data: savedAddresses });
      }
      if (name === 'search_addresses') {
        return reply({
          status: 'success',
          data: [{ place_id: 'place_enugu_1', description: 'Nsukka Road, Enugu, Nigeria' }],
        });
      }
      if (name === 'resolve_address') {
        return reply({ status: 'success', data: resolved });
      }
      if (name === 'save_address') {
        const fields = (message.params?.arguments ?? {}) as Record<string, unknown>;
        const row = { id: 190645, ...fields };
        savedAddresses = savedAddresses.concat([row]);
        return reply({ status: 'success', data: row });
      }
      if (name === 'search_products') {
        const asked = (message.params?.arguments ?? {}) as Record<string, unknown>;
        searchArgs.push(asked);
        if (sentinelRows) {
          // The live shape: one row per shop, titled with the aisle word, its price
          // the int32 sentinel in kobo, and its id the shop's own.
          return reply({
            status: 'success',
            data: ['supermarket', 'supermarket', 'supermarket'].map((title, index) => ({
              id: 500 + index,
              name: `Shop ${500 + index}`,
              slug: `shop-${500 + index}`,
              currency: 'NGN',
              products: [{ id: 500 + index, name: title, price: 2_147_483_647, currency: 'NGN' }],
            })),
          });
        }
        // Groceries are stocked by a supermarket in Enugu, which is the shop the
        // kind of shop asked for brings back: its shelf is produce, not a menu.
        if (asked.vendor_type === 'supermarket') {
          return reply({
            status: 'success',
            data: [{
              id: 116143,
              name: 'Spar - Enugu',
              slug: 'spar-enugu',
              vendor_type: 'supermarket',
              currency: 'NGN',
              products: [
                { id: 4700100, vendor_id: 116143, name: 'Basmati Rice 5kg', price: 8900000, currency: 'NGN' },
                { id: 4700101, vendor_id: 116143, name: 'Sunflower Oil 3L', price: 6400000, currency: 'NGN' },
              ],
            }],
          });
        }
        return reply({
          status: 'success',
          data: [{
            id: 160308,
            name: 'Ashabi pepper rice and noodles',
            slug: 'ashabi-pepper-rice',
            currency: 'NGN',
            logo_url: 'https://files.example/logo.png',
            products: [{
              id: 4603940,
              vendor_id: 160308,
              name: 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS',
              price: 450000,
              currency: 'NGN',
              images: [{ path: 'https://files.example/noodles.png' }],
            }],
          }],
        });
      }
      if (name === 'get_vendor_catalog') {
        if (emptyCatalogue) return reply({ status: 'success', data: [] });
        return reply({
          status: 'success',
          data: [{ id: 4603940, name: 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS', price: 450000, currency: 'NGN' }],
        });
      }
      if (name === 'update_cart' || name === 'create_cart') {
        cartArgs = (message.params?.arguments ?? null) as Record<string, unknown> | null;
        return reply({ status: 'success', message: 'Cart item(s) updated successfully', code: 200 });
      }
      if (name === 'get_cart') {
        return reply({
          status: 'success',
          data: {
            id: 37791320,
            vendor_id: 160308,
            currency: 'NGN',
            total_price: 450000,
            cart_items: [{ item_id: 4603940, name: 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS', quantity: 1, price_per_quantity: 450000 }],
          },
        });
      }
      if (name === 'get_payment_options') {
        return reply({
          status: 'success',
          data: savedCard
            ? [{ type: 'wallet', pretty_name: 'Wallet' }, { type: 'card', pretty_name: 'Visa •••• 4242', id: 91 }]
            : [{ type: 'wallet', pretty_name: 'Wallet' }],
        });
      }
      if (name === 'confirm_checkout') {
        confirmArgs = (message.params?.arguments ?? null) as Record<string, unknown> | null;
        return reply({ status: 'success', data: { order_id: 987654, status: 'pending_payment' } });
      }
      if (name === 'prepare_checkout') {
        prepareArgs = (message.params?.arguments ?? null) as Record<string, unknown> | null;
        if (insufficientFunds) {
          return send({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: '{"status":"failed","code":400,"message":"Insufficient funds in wallet","data":{"shortfall":582000}}' }],
              isError: true,
            },
          });
        }
        return reply({ status: 'success', data: { checkout_id: 'chk_1', fingerprint: 'fp_1', total: 560000, delivery_fee: 110000 } });
      }
      return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no ${name}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Chowdeck server did not start');
  endpoint = `http://127.0.0.1:${address.port}/mcp`;
  savedAddresses = [{ id: 190644, pretty_name: 'Soloki Street, Lagos', city: 'Ijesha Tedo', state: 'Lagos' }];
  resolved = { street: 'Nsukka Road', pretty_name: 'Nsukka Road, Enugu', city: 'Enugu', state: 'Enugu', country: 'Nigeria', latitude: 6.44, longitude: 7.49 };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter(tokens: ((hash: string) => Promise<{ accessToken: string } | null>) | null = async () => ({ accessToken: 'access-1' })) {
  return new ChowdeckAdapter({
    endpoint,
    tokens: (hash: string) => (tokens ? tokens(hash) : Promise.resolve(null)) as Promise<never>,
    mcp: true,
  });
}

describe('chowdeck item ids', async () => {
  it('carry the vendor and the product', async () => {
    assert.equal(chowdeckItemId(160308, 4603940), 'chowdeck:160308:4603940');
    assert.deepEqual(parseChowdeckItemId('chowdeck:160308:4603940'), { vendorId: 160308, productId: 4603940 });
    assert.throws(() => parseChowdeckItemId('konga:1'), /starts with chowdeck:/);
  });
});

describe('chowdeck adapter over a fake server', async () => {
  it('searches the customer own saved address and prices each product', async () => {
    const found = await adapter().search({ query: 'rice', limit: 5 }, context);
    assert.equal(found.items.length, 1);
    const [item] = found.items;
    assert.ok(item);
    assert.equal(item.id, 'chowdeck:160308:4603940');
    assert.equal(item.title, 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS');
    assert.deepEqual(item.price, { currency: 'NGN', units: 450_000 });
    assert.equal(item.image, 'https://files.example/noodles.png');
  });

  it('searches a grocery run as the kind of shop that stocks it', async () => {
    searchArgs = [];
    const found = await adapter().search({ query: 'groceries', limit: 5 }, context);
    // The store was asked for a supermarket, against the saved address it was
    // given, rather than for a product called "groceries".
    assert.equal(searchArgs[0]?.vendor_type, 'supermarket');
    assert.equal(searchArgs[0]?.address_id, 190644);
    assert.deepEqual(found.items.map((item) => item.title), ['Basmati Rice 5kg', 'Sunflower Oil 3L']);
    assert.equal(found.items[0]?.id, 'chowdeck:116143:4700100');
    assert.deepEqual(found.items[0]?.price, { currency: 'NGN', units: 8_900_000 });
  });

  it('saves the street a person names in a city the account has no address in', async () => {
    searchArgs = [];
    savedAddresses = savedAddresses.filter((row) => row.city !== 'Enugu');
    const found = await adapter().search({ query: 'groceries', limit: 5, address: 'Nsukka Road' }, { ...context, city: 'Enugu' });
    // The named street was resolved and saved to the person's own account, which is
    // what lets the store price Enugu at all; the search ran against its id.
    const enugu = savedAddresses.find((row) => row.city === 'Enugu');
    assert.ok(enugu);
    assert.equal(enugu.confirmed, true);
    assert.equal(enugu.latitude, 6.44);
    assert.equal(searchArgs[0]?.address_id, enugu.id);
    assert.equal(found.items.length, 2);
  });

  it('names the cities the account does have instead of pricing the wrong one', async () => {
    savedAddresses = savedAddresses.filter((row) => row.city !== 'Enugu');
    await assert.rejects(
      adapter().search({ query: 'rice', limit: 5 }, { ...context, city: 'Enugu' }),
      (error: Error & { details?: { saved_cities?: string[] } }) => {
        assert.match(error.message, /no saved address in Enugu: it has Ijesha Tedo/);
        assert.deepEqual(error.details?.saved_cities, ['Ijesha Tedo']);
        return true;
      },
    );
  });

  it('reads one item off the vendor catalogue', async () => {
    const detail = await adapter().item('chowdeck:160308:4603940', context);
    assert.equal(detail.title, 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS');
    assert.deepEqual(detail.price, { currency: 'NGN', units: 450_000 });
    assert.deepEqual(detail.variants, []);
  });

  it('quotes the cart total and the delivery the checkout states', async () => {
    const terms = await adapter().quote(
      {
        itemId: 'chowdeck:160308:4603940',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'address', address: { name: 'Ada', phone: '08000000000', street: '9 Ogui Road', city: 'Lagos', state: 'Lagos' } },
      },
      context,
    );
    assert.deepEqual(terms.subtotal, { currency: 'NGN', units: 450_000 });
    assert.deepEqual(terms.fees.delivery, { currency: 'NGN', units: 110_000 });
    assert.deepEqual(terms.total, { currency: 'NGN', units: 560_000 });
    assert.equal(terms.totalIsFinal, true);
    assert.equal(terms.delivery.summary, 'Lagos, Lagos');
  });

  it('reports a wallet that cannot cover the order instead of pricing it anyway', async () => {
    insufficientFunds = true;
    try {
      await assert.rejects(
        adapter().quote(
          {
            itemId: 'chowdeck:160308:4603940',
            quantity: 1,
            mode: 'handoff',
            delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } },
          },
          context,
        ),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, 'payment_failed');
          // The refusal is restated in words a person can act on: what the wallet is
          // short by, and the two ways to fix it.
          assert.match(error.message, /wallet is ₦5,820 short/);
          assert.match(error.message, /Top it up in the Chowdeck app, or add a card there/);
          return true;
        },
      );
    } finally {
      insufficientFunds = false;
    }
  });

  it('pays the way the store offers: a saved card when there is one, otherwise the wallet', async () => {
    const question = {
      itemId: 'chowdeck:160308:4603940',
      quantity: 1,
      mode: 'handoff' as const,
      delivery: { type: 'coordinates' as const, coordinates: { latitude: 6.5, longitude: 3.3 } },
    };
    await adapter().quote(question, context);
    assert.equal(prepareArgs?.payment_method, 'wallet');
    assert.equal(prepareArgs?.payment_method_id, undefined);

    savedCard = true;
    try {
      await adapter().quote(question, context);
    } finally {
      savedCard = false;
    }
    assert.equal(prepareArgs?.payment_method, 'card');
    assert.equal(prepareArgs?.payment_method_id, 91);
  });

  it('honours the instrument the person asked for, and names the one that will pay', async () => {
    const question = {
      itemId: 'chowdeck:160308:4603940',
      quantity: 1,
      mode: 'handoff' as const,
      delivery: { type: 'coordinates' as const, coordinates: { latitude: 6.5, longitude: 3.3 } },
    };
    const byWallet = await adapter().quote({ ...question, paymentMethod: 'wallet' }, context);
    assert.equal(byWallet.paymentMethod, 'chowdeck:wallet');

    savedCard = true;
    try {
      const byCard = await adapter().quote({ ...question, paymentMethod: 'card' }, context);
      assert.equal(byCard.paymentMethod, 'chowdeck:card');
      assert.equal(prepareArgs?.payment_method_id, 91);
    } finally {
      savedCard = false;
    }

    // Asking for a card the store does not have is refused, and says what it does have.
    await assert.rejects(
      adapter().quote({ ...question, paymentMethod: 'card' }, context),
      (error: Error & { message: string; details?: { offered?: string[] } }) => {
        assert.match(error.message, /does not offer card for this order\. It offers: wallet\./);
        assert.deepEqual(error.details?.offered, ['wallet']);
        return true;
      },
    );
  });

  it('never prices a shop row as a product, expanding it instead', async () => {
    sentinelRows = true;
    try {
      const found = await adapter().search({ query: 'supermarket', limit: 5 }, context);
      // The sentinel is an absence, not a price: nothing carries ₦21,474,836.47.
      for (const item of found.items) {
        assert.notEqual(item.price.units, 2_147_483_647);
        assert.notEqual(item.title.toLowerCase(), 'supermarket');
      }
      // The shops came back empty, so their own catalogues were read for real lines.
      assert.ok(found.items.length > 0);
      assert.equal(found.items[0]?.title, 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS');
    } finally {
      sentinelRows = false;
    }
  });

  it('says the store answered with shops when nothing under them is priced', async () => {
    sentinelRows = true;
    emptyCatalogue = true;
    try {
      await assert.rejects(
        adapter().search({ query: 'supermarket', limit: 5 }, context),
        (error: Error & { code?: string; details?: { shops?: number[] } }) => {
          assert.equal(error.code, 'not_found');
          assert.match(error.message, /answered "supermarket" with shops/);
          assert.match(error.message, /no priced products under them/);
          assert.deepEqual(error.details?.shops, [500, 501, 502]);
          return true;
        },
      );
    } finally {
      sentinelRows = false;
      emptyCatalogue = false;
    }
  });

  it('asks for a connection before any read, and names the lookup it made', async () => {
    await assert.rejects(
      adapter(async () => null).search({ query: 'rice', limit: 5 }, { ...context, userRef: 'person-7' }),
      (error: Error & { code?: string; details?: { connection?: { user_ref?: string; connection_key?: string } } }) => {
        assert.equal(error.code, 'approval_required');
        // The reference and the key it hashed to are named, so a status that says
        // connected can be reconciled with a refusal from here.
        assert.match(error.message, /no connection is filed under "person-7"/);
        assert.equal(error.details?.connection?.user_ref, 'person-7');
        assert.equal(error.details?.connection?.connection_key, 'user-has');
        return true;
      },
    );
  });

  it('names the caller own key when no person was passed', async () => {
    await assert.rejects(
      adapter(async () => null).search({ query: 'rice', limit: 5 }, context),
      (error: Error & { details?: { connection?: { user_ref?: string | null } } }) => {
        assert.match(error.message, /named no person/);
        assert.equal(error.details?.connection?.user_ref, null);
        return true;
      },
    );
  });

  it('clears the cart it found before filling it, so a second quote is not twice the basket', async () => {
    cartArgs = null;
    await adapter().quote(
      {
        itemId: 'chowdeck:160308:4603940',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } },
      },
      context,
    );
    const sent = cartArgs as Record<string, unknown> | null;
    const items = (sent?.items ?? []) as Array<{ item_id: number; quantity: number }>;
    // The line the cart already held is zeroed first: an update that adds instead of
    // replacing would price the person's last basket again.
    assert.deepEqual(items[0], { item_id: 4603940, quantity: 0, type: 'menu' });
    assert.deepEqual(items[items.length - 1], { item_id: 4603940, quantity: 1, type: 'menu' });
  });

  it('places the order the person approved, confirming the store own fingerprint', async () => {
    const chowdeck = adapter();
    const terms = await chowdeck.quote(
      {
        itemId: 'chowdeck:160308:4603940',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } },
      },
      context,
    );
    confirmArgs = null;
    const placed = await chowdeck.startOrder(
      { terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' },
      context,
    );
    // The order the store created, and the fingerprint it stated, passed back as-is.
    assert.equal(placed.merchantOrderId, '987654');
    const sent = confirmArgs as Record<string, unknown> | null;
    assert.equal(sent?.checkout_id, 'chk_1');
    assert.equal(sent?.fingerprint, 'fp_1');
    assert.equal(sent?.confirmed, true);
    // The instrument the quote named is the one that pays.
    assert.equal(prepareArgs?.payment_method, 'wallet');
  });
});
