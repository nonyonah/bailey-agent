/**
 * Will this store deliver to this address, and what does it charge?
 *
 * The answer lives on the store's own checkout, after the address is typed in and
 * before anything is paid: the shipping methods it offers, their prices, and the
 * total it states. This module walks a checkout exactly that far and reads what it
 * says — it never fills a card, never presses pay, and never places an order, so
 * asking about a city costs the person nothing.
 *
 * When a store does not deliver to an address it says so in its own words; those
 * words are returned as they are rather than replaced with a guess.
 */
import { CommerceError } from '../../core/errors.ts';
import { parseMoney, type Money } from '../../core/money.ts';
import type { DeliveryAddress } from '../../core/address.ts';
import type { BrowserProvider, Run } from '../../browser/session.ts';
import { reachCardForm } from './checkout.ts';

export interface ShippingMethod {
  /** The store's own wording, such as `Standard delivery 2-4 days`. */
  readonly label: string;
  readonly amount: Money | null;
}

export interface DeliveryRead {
  readonly origin: string;
  readonly city: string;
  readonly state: string;
  /** True when the checkout offered at least one shipping method to this address. */
  readonly reachable: boolean;
  readonly methods: readonly ShippingMethod[];
  /** The shipping charge the checkout states for this address, when it states one. */
  readonly shipping: Money | null;
  /** The order total the checkout states, shipping included, when it states one. */
  readonly total: Money | null;
  readonly currency: string;
  /** What the store said when it would not deliver, in its own words. */
  readonly reason: string | null;
  /** The steps walked, so a reader can see how far the answer came from. */
  readonly steps: readonly string[];
}

export interface DeliveryReadInput {
  readonly provider: BrowserProvider;
  /** Who the checkout is read as; the browser session is keyed by it. */
  readonly userId: string;
  /** The product page whose variant goes in the cart. */
  readonly url: string;
  readonly variantId?: string;
  readonly address: DeliveryAddress;
  readonly quantity?: number;
  readonly email?: string;
  readonly device?: 'desktop' | 'mobile';
}

/**
 * What a checkout says about shipping, read in the page. Kept as one function so
 * it can be handed to `page.evaluate` without closing over anything here.
 */
export function readShipping(): {
  methods: Array<{ label: string; price: string; selected: boolean }>;
  shipping: string;
  total: string;
  currency: string;
  refusal: string;
} {
  const text = (node: Element | null): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const priceIn = (label: string): string => {
    const naira = label.match(/₦\s*([\d.,]+)/);
    if (naira?.[1]) return naira[1].replace(/,/g, '');
    const coded = label.match(/(?:NGN|USD)\s*([\d.,]+)/i);
    if (coded?.[1]) return coded[1].replace(/,/g, '');
    return '';
  };
  // A label that merely mentions shipping is not a shipping method: a checkout
  // also labels "Same as shipping address" and its tip buttons.
  const NOT_A_METHOD = /same as|billing|use a different|tip|discount|gift card|news|offers/i;
  const METHOD_WORDS = /shipping|delivery|deliver|standard|express|pickup|pick up|door/i;

  const methods: Array<{ label: string; price: string; selected: boolean }> = [];
  const seen = new Set<string>();
  const push = (label: string, price: string, selected: boolean) => {
    const clean = label.replace(/\s+/g, ' ').trim();
    if (clean === '' || seen.has(clean)) return;
    seen.add(clean);
    methods.push({ label: clean.length > 160 ? clean.slice(0, 160) : clean, price, selected });
  };

  // Shopify's checkout states delivery as a fieldset of radios, each label naming
  // the zone and its price in the sibling `-secondary` node. That is read first,
  // because it is exact: nothing about tips or billing lives in there.
  const fieldset = document.querySelector('#shipping_methods, fieldset[id*="shipping" i]');
  if (fieldset) {
    for (const input of Array.from(fieldset.querySelectorAll('input[type="radio"]'))) {
      const id = input.getAttribute('id') ?? '';
      const label = id === '' ? null : document.querySelector(`label[for="${CSS.escape(id)}"]`);
      const name = text(label);
      const secondary = id === '' ? null : document.getElementById(`${id}-secondary`);
      push(name, priceIn(text(secondary)) || priceIn(name), input instanceof HTMLInputElement && input.checked);
    }
  }

  // Any other checkout: a label that names a delivery and carries a price. A tip
  // button carries a percentage and is not a delivery, so it is kept out.
  if (methods.length === 0) {
    const NOT_A_METHOD = /same as|billing|use a different|tip|discount|gift card|news|offers|^\s*\d+\s*%/i;
    const METHOD_WORDS = /shipping|delivery|deliver|standard|express|pickup|pick up|door|zone|area/i;
    for (const node of Array.from(document.querySelectorAll('label, [role="radio"], [data-shipping-method], option'))) {
      const label = text(node);
      if (label === '' || NOT_A_METHOD.test(label) || !METHOD_WORDS.test(label)) continue;
      const input = node.querySelector('input') ?? (node instanceof HTMLLabelElement ? node.control : null);
      const selected = (input instanceof HTMLInputElement && input.checked)
        || node.getAttribute('aria-checked') === 'true'
        || (node instanceof HTMLOptionElement && node.selected);
      push(label, priceIn(label), selected);
    }
  }

  // The cost summary states shipping and total; "Subtotal" is not the total.
  const body = text(document.body);
  const amountAfter = (word: RegExp): string => {
    const match = body.match(word);
    if (!match) return '';
    const after = body.slice(match.index ?? 0).slice(0, 80);
    const naira = after.match(/₦\s*([\d.,]+)/);
    if (naira?.[1]) return naira[1].replace(/,/g, '');
    const coded = after.match(/(?:NGN|USD)\s*₦?\s*([\d.,]+)/i);
    return coded?.[1] ? coded[1].replace(/,/g, '') : '';
  };
  const shipping = amountAfter(/(?<!sub)shipping/i);
  const total = amountAfter(/(?<!sub)total/i);

  const REFUSAL = /(no shipping|shipping (?:is )?not available|we (?:do not|don't|cannot|can't) (?:deliver|ship)|not available for (?:this|your) (?:address|area|location))/i;
  const refusal = Array.from(document.querySelectorAll('p, div, span, section, li, [role="alert"]'))
    .filter((node) => node.children.length === 0)
    .map((node) => text(node))
    .find((said) => said !== '' && said.length < 400 && REFUSAL.test(said)) ?? '';

  const currency = /₦|NGN/i.test(body) ? 'NGN' : /US\$|USD/i.test(body) ? 'USD' : '';
  return {
    methods,
    shipping,
    total,
    currency,
    refusal: refusal.trim(),
  };
}

/** The variant a Shopify storefront's cart endpoint takes, read from the product. */
async function variantFromPage(run: Run, url: string): Promise<string> {
  const handle = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  if (handle === '') throw new CommerceError('invalid_input', 'the product page carries no handle to read a variant from');
  const origin = new URL(url).origin;
  const read = await run.page.evaluate(async (asked: string) => {
    const response = await fetch(asked, { headers: { accept: 'application/json' } });
    if (!response.ok) return '';
    const body = (await response.json()) as { variants?: Array<{ id?: unknown; available?: unknown }> };
    const variant = (body.variants ?? []).find((entry) => entry.available !== false) ?? body.variants?.[0];
    return variant?.id === undefined ? '' : String(variant.id);
  }, `${origin}/products/${handle}.js`).catch(() => '');
  if (read === '') {
    throw new CommerceError('merchant_unsupported', 'this store does not publish a variant for its product page, so its checkout cannot be filled');
  }
  return read;
}

export async function readDelivery(input: DeliveryReadInput): Promise<DeliveryRead> {
  const origin = new URL(input.url).origin;
  const host = new URL(origin).hostname;
  const city = input.address.city;
  const state = input.address.state;

  return input.provider.run(
    {
      userId: input.userId,
      city,
      device: input.device ?? 'desktop',
      allowlist: [host],
      // Asking what a city costs is not something to remember as the person's
      // shopping: the session this fills in is thrown away.
      saveSession: false,
    },
    async (run): Promise<DeliveryRead> => {
      await run.open(input.url);
      const variantId = input.variantId ?? await variantFromPage(run, input.url);
      const reached = await reachCardForm(run, {
        origin,
        variantId,
        address: input.address,
        quantity: input.quantity ?? 1,
        ...(input.email === undefined
          ? (input.address.email === undefined ? {} : { email: input.address.email })
          : { email: input.email }),
      });

      const steps = [...reached.steps];
      if (reached.ready === 'address') {
        await run.audit('delivery_address_refused', { city, state, reason: reached.reason });
        return {
          origin, city, state, reachable: false, methods: [], shipping: null, total: null, currency: 'NGN',
          reason: reached.reason, steps,
        };
      }
      if (reached.ready === 'stuck') {
        const said = await run.page.evaluate(readShipping).catch(() => null);
        const refusal = said?.refusal ?? '';
        await run.audit('delivery_read_stuck', { city, state, reason: refusal || reached.reason });
        return {
          origin, city, state, reachable: false, methods: [], shipping: null, total: null, currency: 'NGN',
          reason: refusal || reached.reason, steps,
        };
      }

      // Shipping is priced after the address is accepted, sometimes a few seconds
      // later: read until the checkout states something, rather than reporting the
      // item's own price as if it were the total.
      let said: Awaited<ReturnType<typeof readShipping>> | null = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        said = await run.page.evaluate(readShipping).catch(() => null);
        if (said && (said.methods.length > 0 || said.total !== '' || said.refusal !== '')) break;
        await run.page.waitForTimeout(1_500);
      }

      const money = (value: string): Money | null => {
        if (value === '') return null;
        if (/^0+(?:\.0+)?$/.test(value)) return { currency: said?.currency === 'USD' ? 'USD' : 'NGN', units: 0 };
        try {
          return parseMoney(value, said?.currency === 'USD' ? 'USD' : 'NGN');
        } catch {
          return null;
        }
      };
      // A store that says it will not deliver has answered, whatever price a stale
      // summary still shows: the refusal outweighs the number.
      const refused = (said?.refusal ?? '') !== '';
      const methods: ShippingMethod[] = refused
        ? []
        : (said?.methods ?? []).map((entry) => ({ label: entry.label, amount: money(entry.price) }));
      const total = refused ? null : money(said?.total ?? '');
      const shipping = refused ? null : money(said?.shipping ?? '');
      const reachable = !refused && methods.length > 0 && shipping !== null;
      await run.audit('delivery_read', { city, state, methods: methods.length, reachable, shipping: shipping?.units ?? null });
      return {
        origin, city, state, reachable, methods, total, shipping,
        currency: said?.currency === 'USD' ? 'USD' : 'NGN',
        reason: reachable
          ? null
          : (refused
            ? said?.refusal as string
            : (methods.length > 0
              ? 'the checkout listed shipping methods but has not priced one for this address yet'
              : 'the checkout offered no shipping method for this address')),
        steps,
      };
    },
  );
}
