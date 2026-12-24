/**
 * Two ways to pay for a product found on the open web.
 *
 * Channel3 finds the store link. Zinc can place the order and take USDC on Base,
 * but it is held: it charges before the dashboard opens, and it adds $1. That
 * fee is the person's choice, never Bailey's. Until Zinc is turned on, the only
 * rail offered is the vault card.
 *
 * Solana stays off. USDC means Base.
 */
import { CommerceError } from '../core/errors.ts';

export type PayRail = 'usdc' | 'vault';

export interface ShopOffer {
  readonly url: string;
  /** Zinc can place this order and take USDC on Base. */
  readonly zinc: boolean;
  /** The store's own checkout can be paid with the vault card. */
  readonly vault: boolean;
}

const ZINC_HOSTS = ['amazon.com', 'amazon.co.uk', 'amazon.ca', 'amazon.de', 'walmart.com', 'etsy.com'];

function hostOf(url: string): string {
  const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  return host;
}

/** A retailer Zinc will order from. Shopify stores are named by the caller. */
export function zincHost(url: string): boolean {
  const host = hostOf(url);
  return ZINC_HOSTS.some((known) => host === known || host.endsWith(`.${known}`));
}

export function offerFromUrl(url: string, vaultCheckout = false, shopify = false): ShopOffer {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CommerceError('invalid_input', 'a product url is required');
  }
  if (parsed.protocol !== 'https:') {
    throw new CommerceError('invalid_input', 'the product url has to be https');
  }
  return { url: parsed.toString(), zinc: zincHost(url) || shopify, vault: vaultCheckout };
}

export interface RailChoice {
  readonly rails: readonly PayRail[];
  readonly needs?: 'answer';
  readonly ask: string;
  readonly chosen?: PayRail;
  readonly next_step: string;
  /** What this call did not do. */
  readonly paid: false;
}

const ASK_BOTH = 'Ask which they want. USDC on Base goes through Zinc and adds $1, which some people will not want. The vault card pays the store and does not add that fee. Do not pick for them.';
const ZINC_HELD = 'Zinc is held. It charges before the dashboard opens, and it adds $1. Do not offer USDC. Pay with the vault card, or say this store cannot be paid that way yet.';
const USDC_NEXT = 'USDC on Base, through Zinc. Solana is off. Zinc adds $1 and refunds what the order does not use. Nothing is sent until they approve that amount. This call did not pay.';
const VAULT_NEXT = 'Open the store checkout and pay with the vault card. The card number stays out of chat. This call did not pay.';

/**
 * The rails this product can take, and the one they picked.
 *
 * No choice, when both apply, is a question. A choice the product cannot take
 * is a refusal. Neither branch moves money.
 */
export function chooseRail(offer: ShopOffer, choice?: PayRail, zincEnabled = false): RailChoice {
  if (choice === 'usdc' && !zincEnabled) {
    throw new CommerceError('merchant_unsupported', ZINC_HELD, { rails: offer.vault ? ['vault'] : [] });
  }
  const rails: PayRail[] = [
    ...(offer.zinc && zincEnabled ? ['usdc' as const] : []),
    ...(offer.vault ? ['vault' as const] : []),
  ];
  if (rails.length === 0) {
    throw new CommerceError(
      'merchant_unsupported',
      zincEnabled
        ? 'this product has neither a Zinc order nor a checkout the vault card can pay'
        : 'Zinc is held, and this store has no checkout the vault card can pay',
    );
  }
  if (choice === undefined) {
    if (rails.length === 1 && rails[0] === 'usdc') {
      return { rails, chosen: 'usdc', ask: 'This store is paid in USDC on Base, not with the card. Tell them that, and wait for a yes before any USDC moves.', next_step: USDC_NEXT, paid: false };
    }
    if (rails.length === 1 && rails[0] === 'vault') {
      return { rails, chosen: 'vault', ask: 'This store is paid with their vault card, not with USDC. Tell them that.', next_step: VAULT_NEXT, paid: false };
    }
    return { rails, needs: 'answer', ask: ASK_BOTH, next_step: 'Wait for their answer, then call again with choice set to usdc or vault.', paid: false };
  }
  if (!rails.includes(choice)) {
    const only = rails[0] === 'usdc' ? 'USDC on Base' : 'the vault card';
    throw new CommerceError('merchant_unsupported', `this product cannot be paid that way; it takes ${only}`, { rails });
  }
  return {
    rails,
    chosen: choice,
    ask: choice === 'usdc' ? 'They chose USDC on Base. Show the amount, including Zinc’s $1, and wait for approval.' : 'They chose the vault card. Send the approval link and do not ask for the card number.',
    next_step: choice === 'usdc' ? USDC_NEXT : VAULT_NEXT,
    paid: false,
  };
}
