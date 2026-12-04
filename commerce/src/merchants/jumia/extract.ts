/**
 * Extraction functions that run inside the merchant page. Each one is
 * self-contained on purpose: Playwright serialises it into the browser, so it
 * may not reference anything outside its own body.
 */

export function extractCatalog(input: { limit: number }): Array<{
  title: string;
  price: string;
  url: string;
  image: string;
  sku: string;
}> {
  const out: Array<{ title: string; price: string; url: string; image: string; sku: string }> = [];
  const cards = Array.from(document.querySelectorAll('article.prd, article._fb, [data-catalog-item]'));
  for (const card of cards) {
    const anchor = card.querySelector('a.core, a[href]') as HTMLAnchorElement | null;
    if (!anchor) continue;
    const name = (card.querySelector('.name, [data-catalog-name]')?.textContent ?? '').trim();
    const price = (card.querySelector('[data-cy="price"], .prc, .price')?.textContent ?? '').trim();
    const image = (card.querySelector('img') as HTMLImageElement | null)?.src ?? '';
    const skuMatch = /-(\d{6,})\.html/.exec(anchor.getAttribute('href') ?? '');
    if (!name || !price || !skuMatch) continue;
    out.push({ title: name, price, url: anchor.href, image, sku: skuMatch[1] as string });
    if (out.length >= input.limit) break;
  }
  return out;
}

export function extractProduct(): {
  title: string;
  price: string;
  image: string;
  variants: Array<{ id: string; title: string; price: string; available: boolean }>;
  addOns: Array<{ id: string; title: string; price: string }>;
  signedIn: boolean;
} {
  const priceOf = (node: Record<string, unknown> | undefined): string => {
    if (!node) return '';
    const offers = node.offers as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
    const offer = Array.isArray(offers) ? offers[0] : offers;
    if (!offer) return '';
    if (typeof offer.price === 'string') return offer.price;
    if (typeof offer.lowPrice === 'string') return offer.lowPrice;
    return '';
  };
  const walk = (node: unknown): string => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = walk(child);
        if (found) return found;
      }
      return '';
    }
    if (!node || typeof node !== 'object') return '';
    const record = node as Record<string, unknown>;
    if (record['@type'] === 'Product') {
      const found = priceOf(record);
      if (found) return found;
    }
    return walk(record['@graph']);
  };
  let price = '';
  for (const block of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      price = walk(JSON.parse(block.textContent ?? ''));
    } catch {
      continue;
    }
    if (price) break;
  }
  price ||= (document.querySelector('[data-cy="price"], .price')?.textContent ?? '').trim();

  const variants = Array.from(document.querySelectorAll('[data-variant]')).map((node) => ({
    id: node.getAttribute('data-variant') ?? '',
    title: (node.querySelector('[data-variant-title]')?.textContent ?? '').trim(),
    price: (node.querySelector('[data-variant-price]')?.textContent ?? '').trim(),
    available: node.getAttribute('data-available') !== 'false',
  }));
  const addOns = Array.from(document.querySelectorAll('[data-addon]')).map((node) => ({
    id: node.getAttribute('data-addon') ?? '',
    title: (node.querySelector('[data-addon-title]')?.textContent ?? '').trim(),
    price: (node.querySelector('[data-addon-price]')?.textContent ?? '').trim(),
  }));

  return {
    title: (document.querySelector('h1')?.textContent ?? '').trim(),
    price,
    image: (document.querySelector('img[data-main-image], .img img') as HTMLImageElement | null)?.src ?? '',
    variants,
    addOns,
    signedIn: document.body.getAttribute('data-signed-in') === 'true',
  };
}

export function extractCart(): {
  rows: Array<{ title: string; quantity: number; price: string }>;
  subtotal: string;
  delivery: string;
  total: string;
  empty: boolean;
  signedIn: boolean;
} {
  const text = (selector: string): string => (document.querySelector(selector)?.textContent ?? '').trim();
  const rows = Array.from(document.querySelectorAll('[data-cart-row]')).map((row) => ({
    title: (row.querySelector('[data-cart-title]')?.textContent ?? '').trim(),
    quantity: Number((row.querySelector('[data-cart-quantity]')?.textContent ?? '1').replace(/\D/g, '')) || 1,
    price: (row.querySelector('[data-cart-price]')?.textContent ?? '').trim(),
  }));
  return {
    rows,
    subtotal: text('[data-cart-subtotal]'),
    delivery: text('[data-cart-delivery]'),
    total: text('[data-cart-total]'),
    empty: document.body.getAttribute('data-cart-empty') === 'true' || rows.length === 0,
    signedIn: document.body.getAttribute('data-signed-in') === 'true',
  };
}

export function extractOrders(): Array<{ reference: string; title: string; total: string; status: string }> {
  return Array.from(document.querySelectorAll('[data-order-row], article.order, tr.order')).map((row) => ({
    reference: row.getAttribute('data-order-id') ?? '',
    title: (row.querySelector('[data-order-title]')?.textContent ?? '').trim(),
    total: (row.querySelector('[data-order-total]')?.textContent ?? '').trim(),
    status: (row.querySelector('[data-order-status]')?.textContent ?? '').trim(),
  }));
}
