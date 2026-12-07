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
    // A card holds several anchors: wishlist, vendor and the product itself. The
    // product is the one whose href carries the sku, wherever it sits in the card.
    const anchors = Array.from(card.querySelectorAll('a[href]')) as HTMLAnchorElement[];
    const anchor = anchors.find((link) => /-\d{6,}\.html$/.test(link.getAttribute('href') ?? ''));
    if (!anchor) continue;
    const skuMatch = /-(\d{6,})\.html$/.exec(anchor.getAttribute('href') ?? '');
    const name = (card.querySelector('.name, [data-catalog-name]')?.textContent ?? '').trim();
    const price = (card.querySelector('[data-cy="price"], .prc, .price')?.textContent ?? '').trim();
    // Jumia serves card art lazily: src holds a 1x1 SVG placeholder until data-src
    // (or a srcset entry) carries the real thumbnail.
    const img = card.querySelector('img') as HTMLImageElement | null;
    const image = img ? (img.getAttribute('data-src') || img.srcset.split(',')[0]?.trim().split(' ')[0]
      || img.src) : '';
    if (!name || !price || !skuMatch) continue;
    out.push({ title: name, price, url: anchor.href, image, sku: skuMatch[1] as string });
    if (out.length >= input.limit) break;
  }
  return out;
}

/**
 * What the catalog page actually showed, for the audit log when extraction comes
 * back empty. A selector change and a genuine no-results page look identical to
 * the caller, so record the evidence instead of guessing.
 */
export interface CatalogInspection {
  url: string;
  title: string;
  cardCount: number;
  counts: Record<string, number>;
  anchors: Array<{ href: string; className: string }>;
  bodyStart: string;
  challenge: string | null;
}

export function inspectCatalog(): CatalogInspection {
  const count = (selector: string) => document.querySelectorAll(selector).length;
  const body = (document.body?.innerText ?? '').trim();
  const markers = [
    'just a moment',
    'attention required',
    'access denied',
    'request rejected',
    'verify you are human',
    'enable javascript and cookies to continue',
    'unusual traffic',
    'captcha',
    'performing security verification',
  ];
  const haystack = `${document.title}\n${body}`.toLowerCase().slice(0, 20_000);
  return {
    url: location.href,
    title: document.title,
    cardCount: count('article.prd, article._fb, [data-catalog-item]'),
    counts: {
      'article.prd': count('article.prd'),
      'a.core': count('a.core'),
      '.name': count('.name'),
      '.prc': count('.prc'),
      '[data-cy="price"]': count('[data-cy="price"]'),
    },
    anchors: (Array.from(document.querySelectorAll('article.prd a[href]')) as HTMLAnchorElement[])
      .slice(0, 8)
      .map((anchor) => ({ href: anchor.getAttribute('href') ?? '', className: anchor.className })),
    bodyStart: body.slice(0, 400),
    challenge: markers.find((marker) => haystack.includes(marker)) ?? null,
  };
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
  if (!price) {
    let best = '';
    let largest = 0;
    for (const node of Array.from(document.querySelectorAll('span, div'))) {
      if (node.children.length) continue;
      const text = (node.textContent ?? '').trim();
      if (!/^₦\s?[\d,]+(\.\d+)?$/.test(text)) continue;
      const size = Number.parseFloat(getComputedStyle(node as HTMLElement).fontSize) || 0;
      if (size > largest) {
        best = text;
        largest = size;
      }
    }
    price = best;
  }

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
    image: (() => {
      const img = document.querySelector('img[data-main-image], .img img') as HTMLImageElement | null;
      return img ? (img.getAttribute('data-src') || img.srcset.split(',')[0]?.trim().split(' ')[0] || img.src) : '';
    })(),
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
  const naira = /₦\s*[\d,]+(?:\.\d{1,2})?/;
  const text = (selector: string): string => (document.querySelector(selector)?.textContent ?? '').trim();
  const leafWith = (label: RegExp): string => {
    const leaf = Array.from(document.querySelectorAll('*')).find(
      (node) => node.children.length === 0 && label.test((node.textContent ?? '').trim()),
    );
    return leaf ? ((leaf.parentElement?.textContent ?? '').match(naira)?.[0] ?? '') : '';
  };

  const rows: Array<{ title: string; quantity: number; price: string }> = [];
  for (const card of Array.from(document.querySelectorAll('article, [data-cart-row]'))) {
    const anchor = (Array.from(card.querySelectorAll('a[href]')) as HTMLAnchorElement[]).find((link) =>
      /-\d{6,}\.html$/.test(link.getAttribute('href') ?? ''),
    );
    if (!anchor && !card.hasAttribute('data-cart-row')) continue;
    const title = (card.querySelector('.name, [data-cart-title], h3')?.textContent ?? '').trim();
    const price = (card.querySelector('.prc, [data-cart-price]')?.textContent ?? '').trim();
    const quantityText =
      (card.querySelector('input[name="quantity"], [data-cy="qty-input"]') as HTMLInputElement | null)?.value ??
      (card.querySelector('[data-cart-quantity]')?.textContent ?? '');
    const quantity = Number(quantityText.replace(/\D/g, '')) || 1;
    if (!title || !price) continue;
    rows.push({ title, quantity, price });
  }

  const checkout = Array.from(document.querySelectorAll('button, a'))
    .map((node) => (node.textContent ?? '').trim())
    .find((label) => /^checkout\s*\(/i.test(label));
  const computedTotal = checkout ? (checkout.match(naira)?.[0] ?? '') : '';
  const computedSubtotal = leafWith(/^subtotal$/i);

  return {
    rows,
    subtotal: text('[data-cart-subtotal]') || computedSubtotal,
    delivery: text('[data-cart-delivery]') || leafWith(/^delivery$/i),
    total: text('[data-cart-total]') || computedTotal || computedSubtotal,
    empty:
      document.body.getAttribute('data-cart-empty') === 'true' ||
      /your cart is empty|cart is empty/i.test(document.body?.innerText ?? '') ||
      rows.length === 0,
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
