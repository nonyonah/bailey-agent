/**
 * How a store can be paid, in words a person can choose from.
 *
 * A mode is an implementation word — `handoff`, `browser` — and nobody should ever
 * have to read it. Each one is named for who actually pays: you, in the store's own
 * app; or Bailey, on the store's own website, with the card in the vault. The
 * fields are what a conversation needs and nothing else: the name, who pays, the
 * one line that lands it, what the person needs first, and how it ends.
 */
import type { OrderMode } from './merchant.ts';

/** What a person is choosing between, not what the code calls it. */
export interface PaymentModeChoice {
  readonly mode: OrderMode;
  /** The name to say out loud. */
  readonly name: string;
  readonly who_pays: 'you' | 'Bailey';
  readonly one_liner: string;
  readonly you_need: string;
  readonly how_it_ends: string;
}

const LABELS: Record<string, string> = {
  chowdeck: 'Chowdeck',
  jumia: 'Jumia',
  konga: 'Konga',
  opencommerce: 'OpenCommerce',
  crossmint: 'Crossmint',
  supermart: 'Supermart',
  cinema: 'the cinema',
};

/**
 * A cinema takes payment on its own page: the person pays there by card, or
 * transfers to the bank account that page states. It is not the person's store
 * wallet and there is no PIN in an app.
 */
const CINEMA_STORES = new Set(['cinema']);

/**
 * Stores whose one way to pay is the card in the vault, approved with a passkey:
 * Bailey places the order through the store's own checkout API — not in the
 * person's app, and not on a store page a browser drives.
 */
const CARD_VAULT_STORES = new Set(['opencommerce']);

/**
 * Stores Bailey buys on through Crossmint Agent Checkouts: Crossmint runs the
 * store's own checkout and pays with the card in the Crossmint vault, and the
 * person approves the amount once with their passkey.
 */
const CROSSMINT_STORES = new Set(['crossmint']);

/**
 * Stores where the person pays on the store's own page: Bailey fills the cart in
 * their session and hands it over; they log in and pay there. No wallet in an app
 * and no card in the vault.
 */
const STORE_HANDOFF_STORES = new Set(['jumia', 'konga']);

/** The store's name as a person says it, never its id. */
export function merchantLabel(merchant: string): string {
  const known = LABELS[merchant];
  if (known !== undefined) return known;
  const trimmed = merchant.trim();
  if (trimmed === '') return 'the store';
  return `${trimmed[0]?.toUpperCase() ?? ''}${trimmed.slice(1)}`;
}

function handoff(store: string): PaymentModeChoice {
  return {
    mode: 'handoff',
    name: 'Pay from your wallet in the app',
    who_pays: 'you',
    one_liner: `Bailey places the order at ${store} for you, paid from your ${store} wallet or the card you keep there; the app asks for your PIN to release it.`,
    you_need: `a ${store} account with money in its wallet or a card saved in it`,
    how_it_ends: `${store} confirms the order, and the app shows you its delivery PIN.`,
  };
}

function storeHandoff(store: string): PaymentModeChoice {
  return {
    mode: 'handoff',
    name: `Pay on ${store}'s own page`,
    who_pays: 'you',
    one_liner: `Bailey fills your cart at ${store}; you log in and pay on ${store}'s own page.`,
    you_need: `a ${store} account`,
    how_it_ends: `${store} confirms the order on its own page; your password and card stay with ${store}.`,
  };
}

function cardVault(): PaymentModeChoice {
  return {
    mode: 'handoff',
    name: 'Pay by card in your vault',
    who_pays: 'Bailey',
    one_liner: 'Bailey places the order at the store and pays with the card in your vault; you approve the payment once with your passkey.',
    you_need: 'a card in your vault',
    how_it_ends: 'You approve the payment with your passkey on the link Bailey sends, and the order is placed then.',
  };
}

function crossmint(): PaymentModeChoice {
  return {
    mode: 'handoff',
    name: 'Pay by card through Crossmint',
    who_pays: 'Bailey',
    one_liner: 'Bailey runs the store\'s checkout through Crossmint and pays with the card in your Crossmint vault; you approve the amount once with your passkey.',
    you_need: 'a card in your Crossmint vault',
    how_it_ends: 'You approve the amount with your passkey, Crossmint places the order at the store, and the store sends its receipt.',
  };
}

function cinema(genesis = false): PaymentModeChoice {
  if (genesis) {
    return {
      mode: 'handoff',
      name: 'Pay on Genesis\'s own payment page',
      who_pays: 'you',
      one_liner: 'You book and pay on Genesis\'s own page. Bailey sends that page; there is no passkey step, and Genesis takes no bank transfer here.',
      you_need: 'your card, on Genesis\'s own page',
      how_it_ends: 'You pick seats and pay on Genesis\'s own page, and Genesis confirms the booking and sends the tickets.',
    };
  }
  return {
    mode: 'handoff',
    name: 'Pay on the cinema\'s own payment page',
    who_pays: 'you',
    one_liner: 'Bailey creates the booking at the cinema and opens its own payment page: you pay there by card, or transfer to the bank account that page states.',
    you_need: 'your card, or your bank app for the transfer',
    how_it_ends: 'The cinema confirms the booking and sends the tickets; a transfer is confirmed on the cinema\'s own page.',
  };
}

function browser(store: string): PaymentModeChoice {
  return {
    mode: 'browser',
    name: 'Pay by card at checkout',
    who_pays: 'Bailey',
    one_liner: `Bailey fills ${store}'s own checkout and pays with the card in your vault, through the processor the page uses.`,
    you_need: `a card in your vault, and one sign-in to ${store}`,
    how_it_ends: 'You approve once with your passkey; the card pays the page, and your order PIN comes back here.',
  };
}

/** A cinema chain's own rules: Genesis takes cards only, on its own payment page. */
export interface PaymentModeOptions {
  readonly genesis?: boolean;
  /** Viva card: the vault fills Nomba after the passkey approval. Not a transfer. */
  readonly card?: boolean;
}

/** The choices this store actually offers, in the order a person would weigh them. */
export function paymentModeChoices(merchant: string, modes: readonly OrderMode[], options: PaymentModeOptions = {}): PaymentModeChoice[] {
  const store = merchantLabel(merchant);
  const wanted = new Set(modes);
  const choices: PaymentModeChoice[] = [];
  // Paying yourself first: it is the one that always exists, and the cheaper ask.
  if (wanted.has('handoff')) choices.push(CINEMA_STORES.has(merchant) ? cinema(options.genesis === true) : CROSSMINT_STORES.has(merchant) ? crossmint() : CARD_VAULT_STORES.has(merchant) ? cardVault() : STORE_HANDOFF_STORES.has(merchant) ? storeHandoff(store) : handoff(store));
  if (wanted.has('browser')) choices.push(browser(store));
  return choices;
}

/**
 * The sentence that offers them, ready to send as-is. It asks a question only when
 * there is something to choose: a person told "which one?" with one option learns
 * to ignore the question.
 */
export function paymentModesLine(merchant: string, modes: readonly OrderMode[], options: PaymentModeOptions = {}): string {
  const store = merchantLabel(merchant);
  const choices = paymentModeChoices(merchant, modes, options);
  if (choices.length === 0) return `There is no way to pay ${store} right now.`;
  if (choices.length === 1) {
    const only = choices[0] as PaymentModeChoice;
    if (CINEMA_STORES.has(merchant)) {
      return options.genesis === true
        ? 'At Genesis you book and pay on its own page — Bailey sends that page, there is no passkey step, and Genesis takes no bank transfer here.'
        : options.card === true
          ? 'At the cinema you pay by card: after you approve with your passkey, the vault card is filled into Nomba on the cinema\'s own payment page.'
          : 'At the cinema you pay on its own payment page — by card, or by bank transfer to the account that page states.';
    }
    if (CARD_VAULT_STORES.has(merchant)) {
      return 'Bailey pays by card from your vault: it places the order at the store and pays with the card in your vault — you approve the payment once with your passkey.';
    }
    if (CROSSMINT_STORES.has(merchant)) {
      return 'Bailey pays by card through Crossmint: it runs the store\'s checkout and pays with the card in your Crossmint vault — you approve the amount once with your passkey.';
    }
    if (STORE_HANDOFF_STORES.has(merchant) && only.mode === 'handoff') {
      return `At ${store}, Bailey fills your cart and hands it to you: you log in and pay on ${store}'s own page.`;
    }
    return only.mode === 'browser'
      ? `At ${store}, Bailey pays by card: it fills ${store}'s own checkout and pays with the card in your vault — you sign in there once, and approve once with your passkey.`
      : `At ${store} you pay from your own account in the app — your wallet or the card you keep there; Bailey places the order and the app asks for your PIN.`;
  }
  return [
    `${store} takes payment two ways.`,
    `**Pay from your wallet in the app** — Bailey places the order for you and it comes out of your ${store} wallet; the app asks for your PIN to release it.`,
    `**Pay by card at checkout** — Bailey fills ${store}'s own checkout and pays with the card in your vault through the page's processor; you approve once with your passkey, and your order PIN comes back here.`,
    'Which one?',
  ].join(' ');
}

/**
 * Which mode is in force, said plainly, for a quote or an order. The person chose
 * between two things once; every step that follows repeats which one they are in,
 * so nobody has to remember the earlier message to know who is paying.
 */
export function paymentModeStatement(merchant: string, mode: OrderMode, options: PaymentModeOptions = {}): string {
  if (CINEMA_STORES.has(merchant)) {
    return options.genesis === true
      ? 'You are booking and paying on Genesis\'s own page — there is no passkey step, and Genesis takes no bank transfer here.'
      : options.card === true
        ? 'You are paying the cinema by card: after you approve with your passkey, the vault card is filled into Nomba on the cinema\'s own payment page.'
        : 'You are paying the cinema on its own payment page — by card, or by bank transfer to the account that page states.';
  }
  if (CARD_VAULT_STORES.has(merchant)) {
    return 'Bailey is paying the store with the card in your vault: you approve the payment once with your passkey on the link Bailey sends, and the order is placed then.';
  }
  if (CROSSMINT_STORES.has(merchant)) {
    return 'Bailey is paying the store through Crossmint with the card in your Crossmint vault: you approve the amount once with your passkey, and the order is placed then.';
  }
  if (STORE_HANDOFF_STORES.has(merchant)) {
    return `You are paying ${merchantLabel(merchant)} on its own page: Bailey fills your cart, and you log in and pay there.`;
  }
  const store = merchantLabel(merchant);
  return mode === 'browser'
    ? `Bailey is paying ${store} by card at its own checkout, with the card in your vault; you sign in to ${store} once, then approve once with your passkey, and the order PIN comes back here.`
    : `You are paying ${store} from your own account in its app — your wallet or the card you keep there; Bailey places the order and the app asks for your PIN.`;
}
