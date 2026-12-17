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
        return reply({ status: 'success', data: [{ id: 190644, pretty_name: 'Soloki Street, Lagos', city: 'Ijesha Tedo', state: 'Lagos' }] });
      }
      if (name === 'search_products') {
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
        return reply({
          status: 'success',
          data: [{ id: 4603940, name: 'NODDLES AND EGGS WITH PLANTAIN AND DRINKS', price: 450000, currency: 'NGN' }],
        });
      }
      if (name === 'update_cart' || name === 'create_cart') {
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
      if (name === 'prepare_checkout') {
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
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter(tokens: ((hash: string) => Promise<{ accessToken: string } | null>) | null = async () => ({ accessToken: 'access-1' })) {
  return new ChowdeckAdapter({
    endpoint,
    tokens: (hash: string) => (tokens ? tokens(hash) : Promise.resolve(null)) as Promise<never>,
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

  it('asks for a connection before any read, instead of pretending', async () => {
    await assert.rejects(
      adapter(async () => null).search({ query: 'rice', limit: 5 }, context),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'approval_required');
        return true;
      },
    );
  });

  it('refuses to place an order while the checkout shape is unobserved', async () => {
    const konga = adapter();
    const terms = await konga.quote(
      {
        itemId: 'chowdeck:160308:4603940',
        quantity: 1,
        mode: 'handoff',
        delivery: { type: 'coordinates', coordinates: { latitude: 6.5, longitude: 3.3 } },
      },
      context,
    );
    await assert.rejects(
      konga.startOrder({ terms, approvalUrl: 'https://review.invalid/#x', maxSpend: terms.total, userRefHash: 'u' }, context),
      /ordering at Chowdeck is not enabled yet/,
    );
  });
});
