/**
 * A small local store that speaks the markup the Jumia adapter reads. Tests use
 * it so parsing, cart reads and the handoff boundary are exercised for real
 * without touching a live merchant.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export interface FakeOrderRow {
  readonly title: string;
  readonly total: string;
  readonly status: string;
  readonly reference?: string;
}

export interface FakeStore {
  readonly origin: string;
  /** Tests place an order on the merchant side, the way a person's payment would. */
  placeOrder(row: FakeOrderRow): void;
  close(): Promise<void>;
}

interface Jar {
  items: Array<{ sku: string; title: string; price: number; quantity: number }>;
}

const CATALOG = [
  { sku: '123456789', title: 'Generic Notebook A5', price: 5200, url: '/generic-notebook-a5-123456789.html' },
  { sku: '987654321', title: 'Wireless Mouse', price: 22500, url: '/wireless-mouse-987654321.html' },
];

const naira = (value: number) => `₦ ${value.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function page(title: string, body: string, attributes = ''): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body ${attributes}><header><a href="/">Test store</a></header>${body}</body></html>`;
}

function home(): string {
  return page(
    'Test store',
    `<form action="/catalog/" method="get"><input type="search" name="q" aria-label="Search products">
     <button type="submit">Search</button></form>`,
  );
}

function catalog(query: string): string {
  if (query === 'challenge') {
    return page(
      'Just a moment...',
      '<p>Performing security verification</p><p>This website uses a security service to protect against malicious bots.</p>',
    );
  }
  const cards = CATALOG.filter((item) => item.title.toLowerCase().includes(query.toLowerCase()) || query === '')
    .map(
      (item) => `<article class="prd _fb col c-prd">
        <a class="btn _i _rnd" href="/customer/account/login/?tkWl=${item.sku}&amp;return=%2Fcatalog%2F" rel="nofollow"><svg aria-label="Add to wishlist"></svg></a>
        <a class="core" href="${item.url}"><img src="/i/${item.sku}.jpg" alt=""></a>
        <div class="name">${item.title}</div>
        <div class="prc">${naira(item.price)}</div>
      </article>`,
    )
    .join('');
  return page(`Results for ${query}`, `<div data-catalog>${cards}</div>`);
}

function product(sku: string): string {
  const item = CATALOG.find((entry) => entry.sku === sku);
  if (!item) return page('Not found', '<h1>Not found</h1>');
  const structured = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [{ '@type': 'Product', name: item.title, offers: { '@type': 'Offer', price: item.price.toFixed(2) } }],
  });
  return page(
    item.title,
    `<h1>${item.title}</h1>
     <div data-cy="price">${naira(item.price)}</div>
     <script type="application/ld+json">${structured}</script>
     <form method="post" action="/cart/add"><input type="hidden" name="sku" value="${item.sku}">
       <button data-cy="add-to-cart" type="submit">Add to cart</button></form>
     <div data-variant="v1" data-available="true"><span data-variant-title>Blue</span><span data-variant-price>${naira(item.price)}</span></div>
     <div data-addon="a1"><span data-addon-title>Gift wrap</span><span data-addon-price>₦ 500.00</span></div>`,
  );
}

function cart(jar: Jar): string {
  if (jar.items.length === 0) {
    return page('Your cart', '<p>Your cart is empty</p>', 'data-cart-empty="true"');
  }
  const rows = jar.items
    .map(
      (item) => `<tr data-cart-row><td data-cart-title>${item.title}</td>
      <td data-cart-quantity>${item.quantity}</td>
      <td data-cart-price>${naira(item.price * item.quantity)}</td></tr>`,
    )
    .join('');
  const subtotal = jar.items.reduce((total, item) => total + item.price * item.quantity, 0);
  const delivery = 1500;
  return page(
    'Your cart',
    `<table><tbody>${rows}</tbody></table>
     <form id="qty-form" method="post" action="/cart/quantity">
       <input data-cy="qty-input" name="quantity" type="number" min="1" max="10" value="${jar.items[0]?.quantity ?? 1}">
       <button data-cy="qty-submit" type="submit">Update</button>
     </form>
     <div data-cart-subtotal>${naira(subtotal)}</div>
     <div data-cart-delivery>${naira(delivery)}</div>
     <div data-cart-total>${naira(subtotal + delivery)}</div>
     <a data-cy="checkout" href="/checkout/summary/">Checkout</a>`,
  );
}

function orders(rows: readonly FakeOrderRow[]): string {
  if (rows.length === 0) return page('Your orders', '<p data-orders-empty="true">No orders yet</p>');
  const body = rows
    .map(
      (row) => `<tr data-order-row data-order-id="${row.reference ?? ''}">
        <td data-order-title>${row.title}</td>
        <td data-order-total>${row.total}</td>
        <td data-order-status>${row.status}</td></tr>`,
    )
    .join('');
  return page('Your orders', `<table><tbody>${body}</tbody></table>`);
}

function login(): string {
  return page('Sign in', '<h1>Log in</h1><form><input type="password" name="password"><button>Log in</button></form>');
}

function checkoutTotals(jar: Jar): string {
  const subtotal = jar.items.reduce((total, item) => total + item.price * item.quantity, 0);
  return page('Checkout', `<h1>Checkout</h1><div data-cart-total>${naira(subtotal + 1500)}</div>`);
}

function cookies(request: IncomingMessage): Record<string, string> {
  const header = request.headers.cookie ?? '';
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim().split('='))
      .filter((pair) => pair.length === 2)
      .map(([key, value]) => [key as string, value as string]),
  );
}

function body(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    request.on('data', (chunk) => (data += chunk));
    request.on('end', () => resolve(data));
  });
}

export async function startStore(): Promise<FakeStore> {
  const jars = new Map<string, Jar>();
  const placed: FakeOrderRow[] = [];

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const existingJar = cookies(request)['jar'];
    const jarId = existingJar ?? randomUUID();
    const jar = jars.get(jarId) ?? { items: [] };
    jars.set(jarId, jar);
    const signedIn = cookies(request)['sess'] === 'yes';

    const send = (status: number, html: string, headers: Record<string, string> = {}) => {
      const jarHeader = existingJar ? {} : { 'set-cookie': `jar=${jarId}; Path=/; HttpOnly; SameSite=Lax` };
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...jarHeader, ...headers });
      response.end(html);
    };

    if (url.pathname === '/' || url.pathname === '/index.html') return send(200, home());
    if (url.pathname === '/catalog/') return send(200, catalog(url.searchParams.get('q') ?? ''));

    if (request.method === 'POST' && url.pathname === '/cart/add') {
      const form = new URLSearchParams(await body(request));
      const sku = form.get('sku') ?? '';
      const item = CATALOG.find((entry) => entry.sku === sku);
      if (!item) return send(400, page('Bad request', '<p>Unknown sku</p>'));
      const existing = jar.items.find((entry) => entry.sku === sku);
      if (existing) existing.quantity += 1;
      else jar.items.push({ sku, title: item.title, price: item.price, quantity: 1 });
      return send(302, '', { location: '/cart/' });
    }

    if (request.method === 'POST' && url.pathname === '/cart/quantity') {
      const form = new URLSearchParams(await body(request));
      const quantity = Math.max(1, Math.min(10, Number(form.get('quantity') ?? 1)));
      for (const item of jar.items) item.quantity = quantity;
      return send(302, '', { location: '/cart/' });
    }

    if (url.pathname === '/cart/') return send(200, cart(jar));
    if (url.pathname === '/customer/account/') {
      if (!signedIn) return send(302, '', { location: '/customer/account/login/?return=%2Fcustomer%2Faccount%2F' });
      return send(200, page('Your account', '<h1>Your account</h1><p>Signed in</p>'));
    }
    if (url.pathname === '/customer/account/orders/') return send(200, orders(placed));
    if (url.pathname === '/customer/account/login/') return send(200, login());
    if (url.pathname === '/checkout/summary/') {
      if (!signedIn) return send(302, '', { location: '/customer/account/login/?return=%2Fcheckout%2Fsummary%2F' });
      return send(200, checkoutTotals(jar));
    }

    const productMatch = /^\/(?:[a-z0-9-]+)-(\d{6,})\.html$/.exec(url.pathname);
    if (productMatch) return send(200, product(productMatch[1] as string));
    return send(404, page('Not found', '<h1>Not found</h1>'));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    placeOrder: (row) => void placed.unshift(row),
    close: () =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
