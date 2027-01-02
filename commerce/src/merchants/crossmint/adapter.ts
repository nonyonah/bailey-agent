/**
 * Crossmint Agent Checkouts as a merchant: buying on any store's website.
 *
 * A person gives a product link. We start a Crossmint checkout run with that
 * link, the quantity, where it ships and a spending cap; Crossmint opens the
 * store (its agentic protocol when the store speaks one, its own browser when
 * it does not), builds the cart, asks us typed questions when it needs
 * something, and stops at the payment step with the exact total and the
 * merchant. That total is the quote the person approves.
 *
 * Placing the order creates an order intent for that exact total and merchant
 * in the Crossmint vault, answers the payment request with its id, and waits
 * for the merchant's receipt. The card never reaches us: the vault mints the
 * credential inside Crossmint, and the person approves the allowance with
 * their passkey.
 */
import type {
  DeliveryTarget,
  ItemDetail,
  MerchantAdapter,
  MerchantContext,
  MerchantOrderRef,
  MerchantRailId,
  MerchantStatus,
  OrderMode,
  QuoteRequest,
  QuoteTerms,
  SearchInput,
  SearchResult,
  StartOrderRequest,
} from '../../core/merchant.ts';
import { CommerceError } from '../../core/errors.ts';
import { hashTerms } from '../../core/ids.ts';
import { compareMoney, formatMoney, isCurrency, moneyFromUnits, parseMoney, type Currency, type Money } from '../../core/money.ts';
import type { CardVault } from '../../payments/vault.ts';
import {
  CrossmintCheckoutsClient,
  isFinalCheckout,
  isFormInteraction,
  isPaymentInteraction,
  type CrossmintCheckoutRun,
  type CrossmintFormField,
  type CrossmintFormInteraction,
  type CrossmintFormOption,
  type CrossmintPaymentInteraction,
} from './client.ts';

export const CROSSMINT_MERCHANT = 'crossmint';
export const CROSSMINT_ITEM_PREFIX = `${CROSSMINT_MERCHANT}:`;

/** A product link as an item id: the link is the product's identity. */
export function crossmintItemId(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url ?? '').trim());
  } catch {
    throw new CommerceError('invalid_input', 'a product link is required');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CommerceError('invalid_input', 'a product link must be http or https');
  }
  return `${CROSSMINT_ITEM_PREFIX}${parsed.toString()}`;
}

export function parseCrossmintItemId(itemId: string): { url: string } {
  if (!itemId.startsWith(CROSSMINT_ITEM_PREFIX)) {
    throw new CommerceError('invalid_input', 'a crossmint item id starts with crossmint:');
  }
  const raw = itemId.slice(CROSSMINT_ITEM_PREFIX.length);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CommerceError('invalid_input', 'a crossmint item id carries a product link');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CommerceError('invalid_input', 'a product link must be http or https');
  }
  return { url: parsed.toString() };
}

/** Everything the checkout may ask for, gathered from what the person already said. */
interface CheckoutDetails {
  readonly email?: string;
  readonly phone?: string;
  readonly name?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly street?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postalCode?: string;
  readonly country?: string;
  readonly answers: Readonly<Record<string, string>>;
}

function clean(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

type ContactField = 'email' | 'phone' | 'firstName' | 'lastName' | 'name' | 'street' | 'city' | 'state' | 'postalCode' | 'country';

/**
 * The names a store gives the same detail. A checkout asked for `postal` after
 * the person answered `zip` or `postal_code`: one detail, three keys, so the
 * answer is matched by what the key means, not only by its spelling.
 */
const FIELD_ALIASES: Readonly<Record<ContactField, readonly string[]>> = {
  email: ['email', 'emailaddress', 'mail'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'tel', 'telephone', 'cell', 'cellphone'],
  firstName: ['firstname', 'first', 'givenname', 'fname'],
  lastName: ['lastname', 'last', 'familyname', 'surname', 'lname'],
  name: ['name', 'fullname', 'recipient', 'recipientname', 'cardholder', 'cardholdername', 'contactname'],
  street: ['street', 'streetaddress', 'address', 'address1', 'addressline1', 'line1', 'addr', 'addressline'],
  city: ['city', 'town', 'locality', 'suburb'],
  state: ['state', 'province', 'region', 'county', 'stateprovince'],
  postalCode: ['postal', 'postalcode', 'postcode', 'zip', 'zipcode', 'zip5', 'pincode', 'pin', 'postalzip'],
  country: ['country', 'countrycode', 'nation'],
};

const SECTION_PREFIXES = ['billing', 'shipping', 'contact', 'address', 'buyer', 'customer', 'payer', 'payment', 'recipient', 'delivery', 'order', 'checkout', 'personal', 'user'];

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * The address section a key belongs to: `billing.postal_code` is the billing
 * address, `shipping.zip` the shipping one. An answer for one address never
 * answers a field of the other.
 */
type AddressSection = 'billing' | 'shipping';

function sectionOf(key: string): AddressSection | null {
  const normal = normalizeKey(key);
  if (normal.startsWith('billing') && normal.length > 'billing'.length) return 'billing';
  if (normal.startsWith('shipping') && normal.length > 'shipping'.length) return 'shipping';
  return null;
}

/**
 * Field names that mean a secret the person types on the store's own page
 * (card data, password, PIN, one-time code), never into chat or a tool call.
 */
const PROTECTED_FIELD = /^(password|passwd|passcode|pin|pincode|otp|code|onetimecode|verificationcode|authcode|smscode|bvn|cvc|cvv|securitycode|cardnumber|cardnumberconfirm|pan|expiry|expirydate|expiration|expirationdate|expmonth|expyear|cvv2|cvc2)$/i;
const PROTECTED_LABEL = /\b(cvv|cvc|password|passcode|pin|otp|one[- ]time code|verification code|security code|card number|card expiry|expiry date|expiration date|bvn)\b/i;
/** A store's own words for a payment that did not go through. */
const DECLINED_TEXT = /\b(declin\w*|insufficient funds?|not (?:been )?(?:accepted|charged|approved|successful|completed)|rejected|failed|unsuccessful|could not (?:be )?(?:processed|completed)|(?:issue|problem|error)s? (?:processing|with) (?:your |the )?payment|different payment method)\b/i;

/** Whether this form field asks for a secret the person must never be asked for in chat. */
function isProtectedField(field: CrossmintFormField): boolean {
  if (field.handling === 'protected') return true;
  if (keyCandidates(field.key).some((candidate) => PROTECTED_FIELD.test(candidate))) return true;
  const label = `${field.label ?? ''}`;
  const choice = optionsOf(field).length > 0 || selectionKind(field) !== '';
  if (choice) {
    // A choice that asks how to send a code is still a code field. Answering
    // it in chat chooses the channel the one-time code arrives on.
    if (label !== '' && (PROTECTED_LABEL.test(label) || /\b(code|otp)\b/i.test(label))) return true;
    return false;
  }
  return label !== '' && PROTECTED_LABEL.test(label);
}

/** A real decline, not an OTP or 3DS wall that happens to say the payment is unfinished. */
function paymentWasDeclined(text: string): boolean {
  if (!DECLINED_TEXT.test(text)) return false;
  const wall = /\b(one[- ]time(?: code| password)?|otp|3-?d(?:s| secure)|verification code|enter (?:the |your )?code|security code|authenticate your|password|passcode|sign[- ]?in|log[- ]?in)\b/i.test(text);
  const hard = /\b(declin\w*|insufficient funds?|rejected|not (?:been )?charged)\b/i.test(text);
  return !wall || hard;
}

/** The store's own words for the rejected payment, when its question quotes them. */
function declineMessageOf(question: string | null): string | null {
  if (question === null) return null;
  const said = /checkout says\s*[:—-]?\s*["“]([^"”]+)["”]/i.exec(question);
  const text = said?.[1]?.trim();
  return text !== undefined && text !== '' ? text : null;
}

/** The spellings a key stands for: `billing.postal_code` → billingpostalcode, postalcode. */
function keyCandidates(key: string): readonly string[] {
  const out: string[] = [];
  let current = normalizeKey(key);
  if (current === '') return out;
  out.push(current);
  for (let pass = 0; pass < 3; pass += 1) {
    const prefix = SECTION_PREFIXES.find((name) => current.startsWith(name) && current.length > name.length);
    if (prefix === undefined) break;
    current = current.slice(prefix.length);
    if (!out.includes(current)) out.push(current);
  }
  return out;
}

/** Which detail a field asks for, read from its key, label and autocomplete hint. */
function fieldSemantic(field: CrossmintFormField): ContactField | null {
  const hint = hintOf(field);
  if (/e-?mail/.test(hint)) return 'email';
  if (/phone|mobile|\btel\b|telephone/.test(hint)) return 'phone';
  if (/first.?name|given.?name/.test(hint)) return 'firstName';
  if (/last.?name|family.?name|surname/.test(hint)) return 'lastName';
  if (/zip|postal|postcode|pincode/.test(hint)) return 'postalCode';
  if (/country/.test(hint)) return 'country';
  if (/state|province|region/.test(hint)) return 'state';
  if (/city|town/.test(hint)) return 'city';
  if (/address|street|line.?1/.test(hint)) return 'street';
  if (/full.?name|\bname\b|recipient|cardholder/.test(hint)) return 'name';
  for (const candidate of keyCandidates(field.key)) {
    for (const concept of Object.keys(FIELD_ALIASES) as ContactField[]) {
      if (FIELD_ALIASES[concept].includes(candidate)) return concept;
    }
  }
  return null;
}

/**
 * The person's answer for a detail, whichever name they gave it under. An
 * answer keyed to one address section (`billing.*` / `shipping.*`) only answers
 * a field of that same section: the two addresses are different details.
 */
function answerBySemantic(semantic: ContactField, details: CheckoutDetails, section: AddressSection | null = null): string | undefined {
  const aliases = FIELD_ALIASES[semantic];
  const entries = Object.entries(details.answers).filter(([, value]) => value.trim() !== '');
  // An answer filed under the same section wins; an answer filed under the
  // other address section is never used; an unsectioned answer is the fallback.
  const sameSection = entries.filter(([key]) => section !== null && sectionOf(key) === section);
  const unsectioned = entries.filter(([key]) => sectionOf(key) === null);
  for (const [key, value] of [...sameSection, ...unsectioned]) {
    if (keyCandidates(key).some((candidate) => aliases.includes(candidate))) return value.trim();
  }
  switch (semantic) {
    case 'email':
      return details.email;
    case 'phone':
      return details.phone;
    case 'firstName':
      return details.firstName;
    case 'lastName':
      return details.lastName;
    case 'name':
      return details.name;
    case 'street':
      return details.street;
    case 'city':
      return details.city;
    case 'state':
      return details.state;
    case 'postalCode':
      return details.postalCode;
    case 'country':
      return details.country;
  }
}

function splitName(name: string | undefined): { firstName?: string; lastName?: string } {
  const cleaned = clean(name);
  if (cleaned === undefined) return {};
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { firstName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function detailsFrom(request: QuoteRequest): CheckoutDetails {
  const address = request.delivery.type === 'address' ? request.delivery.address : undefined;
  const guest = request.guest;
  const answers = Object.fromEntries(
    Object.entries(request.answers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  const name = clean(guest?.name) ?? clean(address?.name);
  const fromName = splitName(name);
  const draft: CheckoutDetails = { answers };
  const answered = (semantic: ContactField): string | undefined => answerBySemantic(semantic, draft);
  const answeredName = answered('name');
  const fullName = name ?? answeredName ?? ([answered('firstName'), answered('lastName')].filter((part): part is string => part !== undefined).join(' ') || undefined);
  const fromFull = splitName(fullName);
  const firstName = clean(guest?.firstName) ?? fromName.firstName ?? answered('firstName') ?? fromFull.firstName;
  const lastName = clean(guest?.lastName) ?? fromName.lastName ?? answered('lastName') ?? fromFull.lastName;
  return {
    email: clean(guest?.email) ?? clean(address?.email) ?? answered('email'),
    phone: clean(guest?.phone) ?? clean(address?.phone) ?? answered('phone'),
    ...(fullName === undefined ? {} : { name: fullName }),
    ...(firstName === undefined ? {} : { firstName }),
    ...(lastName === undefined ? {} : { lastName }),
    street: clean(address?.street) ?? answered('street'),
    city: clean(address?.city) ?? answered('city'),
    state: clean(address?.state) ?? answered('state'),
    postalCode: clean(address?.postalCode) ?? answered('postalCode'),
    country: clean(address?.country) ?? answered('country'),
    answers,
  };
}

/** Cinema sites whose booking page is a showing, not a product: the task books tickets. */
export function isCinemaUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'genesiscinemas.com' || host.endsWith('.genesiscinemas.com')
      || host === 'vivacinemas.com' || host.endsWith('.vivacinemas.com');
  } catch {
    return false;
  }
}

/** The task Crossmint's agent reads: what to buy, where it goes, how it is paid. */
export function checkoutTask(quantity: number, details: CheckoutDetails, showing?: QuoteRequest['showing']): string {
  if (showing) {
    // The showing's own ticket count is the booking: the caller's quantity may be
    // the default one when the showing carried the count.
    const count = Math.max(1, Math.trunc(showing.tickets >= 1 ? showing.tickets : quantity));
    const parts: string[] = [
      `Book ${count === 1 ? 'one ticket' : `${count} tickets`} for the film "${showing.film}" at the showing on ${showing.date} at ${showing.time}.`,
    ];
    if (showing.ticketLines && showing.ticketLines.length > 0) {
      parts.push(`Choose ${showing.ticketLines.map((line) => `${line.quantity} of "${line.type}"`).join(', ')}.`);
    } else if (showing.ticketType) {
      parts.push(`Choose ${count} of the "${showing.ticketType}" ticket.`);
    } else {
      parts.push(`Choose ${count} of the standard ticket type listed.`);
    }
    const guest = [details.name, details.email, details.phone].filter((part): part is string => part !== undefined).join(', ');
    if (guest !== '') parts.push(`Guest details: ${guest}.`);
    parts.push('Continue to payment. Pay by card.');
    return parts.join(' ');
  }
  const count = Math.max(1, Math.trunc(quantity));
  const parts: string[] = [
    `Go to the checkout for ${count === 1 ? 'one' : count} of this product, with standard delivery.`,
  ];
  const address = [details.name, details.street, details.city, details.state, details.postalCode, details.country]
    .filter((part): part is string => part !== undefined)
    .join(', ');
  if (address !== '') parts.push(`Ship to: ${address}.`);
  if (details.email) parts.push(`Email: ${details.email}.`);
  if (details.phone) parts.push(`Phone: ${details.phone}.`);
  parts.push('Pay by card.');
  return parts.join(' ');
}

function hintOf(field: CrossmintFormField): string {
  return `${field.key} ${field.label ?? ''} ${field.input?.autoComplete ?? ''}`.toLowerCase();
}

function optionsOf(field: CrossmintFormField): readonly CrossmintFormOption[] {
  const options = field.input?.options ?? field.selection?.options;
  return Array.isArray(options) ? options : [];
}

function selectionKind(field: CrossmintFormField): string {
  return field.input?.selection?.kind ?? field.selection?.kind ?? '';
}

function coerceAnswer(field: CrossmintFormField, value: string): unknown {
  const kind = field.input?.kind ?? '';
  if (kind === 'number' || kind === 'integer') {
    const number = Number(value);
    return Number.isFinite(number) ? (kind === 'integer' ? Math.trunc(number) : number) : undefined;
  }
  if (kind === 'boolean') {
    if (/^(true|yes|1)$/i.test(value)) return true;
    if (/^(false|no|0)$/i.test(value)) return false;
    return undefined;
  }
  if (selectionKind(field) === 'many' || kind === 'multi_choice') {
    return value.split(',').map((part) => part.trim()).filter((part) => part !== '');
  }
  return value;
}

/** A choice answer must be one of the options; a label the person used maps to its value. */
function optionValue(field: CrossmintFormField, value: unknown): unknown {
  const options = optionsOf(field);
  if (options.length === 0) return value;
  const fold = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const pick = (entry: unknown): unknown => {
    if (typeof entry !== 'string') return undefined;
    const byValue = options.find((option) => option.value === entry);
    if (byValue) return byValue.value;
    const lower = entry.toLowerCase();
    const byLabel = options.find((option) => (option.label ?? '').toLowerCase() === lower);
    if (byLabel) return byLabel.value;
    // The same choice spelled with other case or punctuation (`email` for
    // `EMAIL`, `E-mail` or `Email address`): one option, never a guess.
    const folded = fold(entry);
    if (folded !== '') {
      const byFoldedValue = options.filter((option) => fold(option.value) === folded);
      if (byFoldedValue.length === 1) return byFoldedValue[0]?.value;
      const byFoldedLabel = options.filter((option) => fold(option.label ?? '') === folded);
      if (byFoldedLabel.length === 1) return byFoldedLabel[0]?.value;
    }
    // A prefix only answers when it names exactly one option: "10" must not pick
    // between "10 (Regular)" and "10 (Wide)".
    const byPrefix = options.filter((option) => {
      const label = (option.label ?? '').toLowerCase();
      return label.startsWith(`${lower} `) || label.startsWith(`${lower}(`);
    });
    return byPrefix.length === 1 ? byPrefix[0]?.value : undefined;
  };
  if (Array.isArray(value)) {
    const mapped = value.map(pick);
    return mapped.every((entry) => entry !== undefined) ? mapped : undefined;
  }
  return pick(value);
}

/** One answer for a field, from what the person said, or undefined when we do not know. */
function answerFor(field: CrossmintFormField, details: CheckoutDetails): unknown {
  let raw: string | undefined = details.answers[field.key];
  if (raw === undefined) {
    // The same key with other punctuation or case (`Size` for `size`).
    const wanted = normalizeKey(field.key);
    for (const [key, value] of Object.entries(details.answers)) {
      if (normalizeKey(key) === wanted) {
        raw = value;
        break;
      }
    }
  }
  if (raw === undefined) {
    // The person may have answered this same detail under another name in the
    // quote (`zip` for `postal`, `postal_code` for `postal`, `billing.postal`),
    // but never across the billing and shipping addresses.
    const semantic = fieldSemantic(field);
    if (semantic !== null) raw = answerBySemantic(semantic, details, sectionOf(field.key));
  }
  if (raw === undefined) return undefined;
  const coerced = coerceAnswer(field, raw);
  if (coerced === undefined) return undefined;
  return optionValue(field, coerced);
}

interface FormPlan {
  readonly answers: Record<string, unknown>;
  readonly missing: readonly CrossmintFormField[];
  readonly protectedFields: readonly CrossmintFormField[];
}

/** What we can answer on a form, and what the person still has to tell us. */
export function planForm(interaction: CrossmintFormInteraction, details: CheckoutDetails): FormPlan {
  const answers: Record<string, unknown> = {};
  const missing: CrossmintFormField[] = [];
  const protectedFields: CrossmintFormField[] = [];
  for (const field of interaction.fields ?? []) {
    // A field that names a secret is protected whether or not the store flagged
    // it: the agent must never be told to ask the person for a card number, CVV,
    // password, PIN or one-time code in chat.
    if (isProtectedField(field)) {
      protectedFields.push(field);
      continue;
    }
    const answer = answerFor(field, details);
    if (answer !== undefined) answers[field.key] = answer;
    else if (field.required !== false) missing.push(field);
  }
  return { answers, missing, protectedFields };
}

function fieldSummary(field: CrossmintFormField): Record<string, unknown> {
  const options = optionsOf(field);
  return {
    key: field.key,
    label: field.label ?? field.key,
    required: field.required !== false,
    ...(field.input?.kind ? { kind: field.input.kind } : {}),
    ...(selectionKind(field) ? { selection: selectionKind(field) } : {}),
    ...(options.length > 0
      ? { options: options.map((option) => ({ value: option.value, label: option.label ?? option.value })) }
      : {}),
  };
}

/**
 * A question field as the person's page receives it: what to show and how to
 * collect it, never a value. A protected field is always marked protected so
 * Crossmint's own input collects it.
 */
function fieldDescriptor(field: CrossmintFormField, protectedField = false): Record<string, unknown> {
  const handling = protectedField || field.handling === 'protected' ? 'protected' : field.handling;
  return {
    key: field.key,
    label: field.label ?? field.key,
    required: field.required !== false,
    ...(handling ? { handling } : {}),
    ...(field.input ? { input: field.input } : { input: { kind: 'text' } }),
    ...(field.selection ? { selection: field.selection } : {}),
  };
}

interface RunEntry {
  /** The checkout run; a fresh one replaces it when the store's question expired. */
  runId: string;
  details: CheckoutDetails;
  readonly answered: Set<string>;
  /** The task the run was started with: a different address or quantity is a different run. */
  readonly taskHash: string;
  readonly deliveryHash: string;
  readonly quantity: number;
  /** What the checkout was started with, so an expired run can be restarted for the same purchase. */
  readonly startUrl: string;
  readonly task: string;
  readonly maxCost: { readonly amount: string; readonly currency: string };
  readonly profileId: string;
  /** True once the payment request has been answered: a timeout now may still have charged. */
  paymentSubmitted?: boolean;
  /** The order intent minted for this run's payment, with the total it covers. */
  orderIntent?: { readonly requestId: string; readonly id: string; readonly total: Money };
}

function paymentWasSubmitted(entry: { paymentSubmitted?: boolean }): boolean {
  return entry.paymentSubmitted === true;
}

export interface CrossmintAdapterOptions {
  readonly client: CrossmintCheckoutsClient;
  /** The vault that creates the order intent the checkout is paid with. */
  readonly vault: Pick<CardVault, 'prepare' | 'enabled' | 'id'>;
  /**
   * A catalogue to find a product link in, when the deployment has one
   * (opencommerce). Its items are turned into Crossmint item ids, so the agent
   * searches the shelf and still quotes the product link through Crossmint.
   */
  readonly catalogue?: (input: SearchInput, context: MerchantContext) => Promise<SearchResult>;
  readonly quoteTtlSeconds?: number;
  readonly now?: () => number;
  /** How long to wait for the checkout to reach the payment step, and to finish paying. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** The ceiling a checkout run may spend, by the currency the delivery country prices in. */
  readonly maxCost?: { readonly USD?: string; readonly NGN?: string };
}

const DEFAULT_MAX_COST = { USD: '500.00', NGN: '500000.00' } as const;

function currencyFor(delivery: DeliveryTarget): 'NGN' | 'USD' {
  if (delivery.type === 'address' && (delivery.address.country ?? '').toUpperCase() === 'NG') return 'NGN';
  return 'USD';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CrossmintAdapter implements MerchantAdapter {
  readonly id = CROSSMINT_MERCHANT;
  readonly modes: readonly OrderMode[] = ['handoff'];
  readonly rails: readonly MerchantRailId[] = ['card_vault'];
  readonly allowlist: readonly string[] = [];
  readonly baskets = false;
  readonly #client: CrossmintCheckoutsClient;
  readonly #vault: Pick<CardVault, 'prepare' | 'enabled' | 'id'>;
  readonly #catalogue?: (input: SearchInput, context: MerchantContext) => Promise<SearchResult>;
  readonly #quoteTtlSeconds: number;
  readonly #now: () => number;
  readonly #waitMs: number;
  readonly #pollMs: number;
  readonly #maxCost: { readonly USD: string; readonly NGN: string };
  readonly #profiles = new Map<string, string>();
  readonly #runs = new Map<string, RunEntry>();

  constructor(options: CrossmintAdapterOptions) {
    this.#client = options.client;
    this.#vault = options.vault;
    if (options.catalogue !== undefined) this.#catalogue = options.catalogue;
    this.#quoteTtlSeconds = options.quoteTtlSeconds ?? 90;
    this.#now = options.now ?? Date.now;
    this.#waitMs = options.waitMs ?? 45_000;
    this.#pollMs = options.pollMs ?? 750;
    this.#maxCost = {
      USD: options.maxCost?.USD ?? DEFAULT_MAX_COST.USD,
      NGN: options.maxCost?.NGN ?? DEFAULT_MAX_COST.NGN,
    };
  }

  /** The vault this adapter pays through, for the browser pages that save a card or approve an allowance. */
  get vault(): Pick<CardVault, 'prepare' | 'enabled' | 'id'> {
    return this.#vault;
  }

  /**
   * Agent Checkouts buys a product link; it does not search a store's catalogue.
   * When the deployment has a catalogue (opencommerce), its results become
   * Crossmint item ids, so the agent finds the product on the shelf and still
   * quotes the product link through Crossmint.
   */
  async search(input: SearchInput, context: MerchantContext): Promise<SearchResult> {
    const catalogue = this.#catalogue;
    if (catalogue === undefined) {
      return {
        items: [],
        cached: false,
        note: 'A product link is bought on the store\'s own checkout. Find the product on the store\'s own site or catalogue first, then quote its link.',
      };
    }
    const found = await catalogue(input, context);
    const items = found.items.flatMap((item) => {
      if (item.url === '') return [];
      try {
        return [{ ...item, id: crossmintItemId(item.url), merchant: CROSSMINT_MERCHANT }];
      } catch {
        return [];
      }
    });
    return {
      items,
      cached: found.cached,
      ...(found.note !== undefined
        ? { note: found.note }
        : items.length === 0
          ? { note: 'A product link is bought on the store\'s own checkout. Find the product on the store\'s own site or catalogue first, then quote its link.' }
          : {}),
    };
  }

  async item(id: string, _context: MerchantContext): Promise<ItemDetail> {
    const { url } = parseCrossmintItemId(id);
    throw new CommerceError('merchant_unsupported', 'a product is priced when the store\'s checkout runs: quote the link instead', {
      url,
    });
  }

  async quote(request: QuoteRequest, context: MerchantContext, attempt = 0): Promise<QuoteTerms> {
    const { url } = parseCrossmintItemId(request.itemId);
    const details = detailsFrom(request);
    const userId = context.userId;
    const key = this.#key(context, request.itemId);
    // A cinema quote carries its ticket count in the showing; the caller's
    // quantity may be the default one, so the showing's own count is the booking.
    const quantity = Math.max(1, Math.trunc(
      request.showing && request.showing.tickets >= 1 ? request.showing.tickets : request.quantity,
    ));
    const taskHash = hashTerms({ quantity, delivery: request.delivery, guest: request.guest ?? null, showing: request.showing ?? null });
    const wantedRun = typeof request.runId === 'string' && request.runId.trim() !== '' ? request.runId.trim() : null;
    let entry = this.#runs.get(key);
    if (wantedRun !== null && (entry === undefined || entry.runId !== wantedRun)) {
      throw new CommerceError('not_found', 'that checkout run is no longer here; quote the link again to start a fresh one', {
        run_id: wantedRun,
      });
    }
    if (entry && entry.taskHash !== taskHash) {
      if (wantedRun !== null) {
        throw new CommerceError('conflict', 'that checkout run was started for a different delivery or quantity; quote again without run_id to start a new one', {
          run_id: wantedRun,
        });
      }
      // A run whose payment was answered may already be charging: cancelling it
      // and starting another could pay twice, so the caller reads that order first.
      if (entry.paymentSubmitted) {
        // A finished run cannot be paying anything: replace it with a fresh one.
        const current = await this.#client.getCheckout(userId, entry.runId).catch(() => null);
        if (current === null || !isFinalCheckout(current.status)) {
          throw new CommerceError('conflict', 'this checkout may already be paying: read the order before quoting another', { run_id: entry.runId });
        }
        this.#runs.delete(key);
        entry = undefined;
      } else {
        // A different address or quantity is a different purchase: the old run's
        // cart ships where the old task said, so it cannot stand for this quote.
        await this.#client.cancelCheckout(userId, entry.runId).catch(() => undefined);
        this.#runs.delete(key);
        entry = undefined;
      }
    }
    if (!entry) {
      const profileId = await this.#profileFor(userId);
      // A cinema prices in naira wherever the person lives; a store prices in the
      // currency its delivery country uses.
      const currency = isCinemaUrl(url) ? 'NGN' : currencyFor(request.delivery);
      const task = checkoutTask(quantity, details, request.showing);
      const maxCost = { amount: this.#maxCost[currency], currency };
      const { runId } = await this.#client.createCheckout(userId, {
        startUrl: url,
        task,
        maxCost,
        profileId,
      });
      entry = {
        runId,
        details,
        answered: new Set(),
        taskHash,
        deliveryHash: hashTerms(request.delivery),
        quantity,
        startUrl: url,
        task,
        maxCost,
        profileId,
      };
      this.#remember(key, entry);
    } else {
      // A re-quote after the store asked a question carries the person's answers.
      // Answers an earlier quote already gave are kept, so a second question never
      // asks again for the first one's answer; a new answer wins over the old.
      entry.details = { ...details, answers: { ...entry.details.answers, ...details.answers } };
    }
    const deadline = Date.now() + this.#waitMs;
    const run = await this.#advance(userId, entry, deadline);
    if (run.status === 'awaiting_input' && isPaymentInteraction(run.requiredAction?.request?.interaction)) {
      this.#requireCardPayment(run.requiredAction.request.interaction, entry.runId);
      return this.#termsFromPayment(request, run.requiredAction.request.interaction, details);
    }
    if (run.status === 'succeeded') {
      if (entry.paymentSubmitted === true) {
        // The payment answer already sent completed the checkout: the store has
        // the order, and a fresh checkout over it would buy a second time. The
        // order's own pay call records the placement from this same run.
        throw new CommerceError(
          'conflict',
          'the checkout completed after the payment was submitted; call pay_with_vault with this order id again to record the placed order instead of quoting another',
          { run_id: entry.runId, next_action: 'pay_with_vault' },
        );
      }
      // The run is spent: a new quote starts a new checkout.
      this.#runs.delete(key);
      if (attempt >= 1) {
        throw new CommerceError('conflict', 'the checkout finished before it could be quoted; try again', { run_id: entry.runId });
      }
      return this.quote(request, context, attempt + 1);
    }
    // A run that may have charged keeps its slot: a re-quote repeats the unknown
    // outcome instead of starting a second purchase. A safe stop (blocked) or a
    // run that never reached payment is spent and can be replaced.
    const mayHaveCharged = entry.paymentSubmitted === true && (run.status === 'failed' || run.status === 'cancelled');
    if (!mayHaveCharged && isFinalCheckout(run.status)) this.#runs.delete(key);
    throw this.#finalError(run, entry.runId, entry.paymentSubmitted === true);
  }

  async startOrder(request: StartOrderRequest, context: MerchantContext): Promise<MerchantOrderRef> {
    const { url } = parseCrossmintItemId(request.terms.itemId);
    const key = this.#key(context, request.terms.itemId);
    const entry = this.#runs.get(key);
    if (!entry) {
      throw new CommerceError('conflict', 'this order has no checkout run; quote the link again');
    }
    // The delivery the cart was built for is what binds placement: the run's task
    // named the address the cart shipped to. The quantity the store reports back
    // can differ from the request (bundles, minimums), and the exact total the
    // person approved is the ceiling, so only the delivery is a hard gate here.
    if (entry.deliveryHash !== request.terms.delivery.targetHash) {
      throw new CommerceError('conflict', 'the checkout was started for a different delivery address; quote the link again');
    }
    const userId = context.userId;
    const deadline = Date.now() + this.#waitMs;
    let run = await this.#advance(userId, entry, deadline);
    // The store's question expired while the person was approving the allowance:
    // a fresh checkout for the same purchase is started, so the verified
    // allowance can still pay it instead of asking for a second verification.
    if (run.status === 'failed' && run.reason === 'input_expired' && entry.paymentSubmitted !== true) {
      // The expired run's answers and allowance belong to that run. Carrying
      // them onto the fresh checkout would skip a question or pay an intent
      // the new run never asked for.
      entry.answered.clear();
      entry.orderIntent = undefined;
      const fresh = await this.#client.createCheckout(userId, {
        startUrl: entry.startUrl,
        task: entry.task,
        maxCost: entry.maxCost,
        profileId: entry.profileId,
      });
      entry.runId = fresh.runId;
      run = await this.#advance(userId, entry, Date.now() + this.#waitMs);
    }
    if (run.status === 'succeeded') return this.#placed(run, url, entry.runId, entry.orderIntent?.id);
    if (isFinalCheckout(run.status)) throw this.#finalError(run, entry.runId, entry.paymentSubmitted === true);

    // The checkout is at the payment step. Each payment request is answered with
    // an order intent for its exact amount; a merchant that reprices within the
    // approved ceiling asks again, and gets a fresh intent for the new total.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (run.status !== 'awaiting_input' || !isPaymentInteraction(run.requiredAction?.request?.interaction)) {
        throw new CommerceError('conflict', 'the checkout is not at the payment step; quote the link again', { run_id: entry.runId });
      }
      const requestId = run.requiredAction.requestId;
      const payment = run.requiredAction.request.interaction;
      this.#requireCardPayment(payment, entry.runId);
      const total = this.#money(payment, 'the checkout did not state an amount');
      if (total.currency !== request.maxSpend.currency || compareMoney(total, request.maxSpend) > 0) {
        throw new CommerceError(
          'approval_changed',
          `the store's total is now ${formatMoney(total)} ${total.currency}, above the ${formatMoney(request.maxSpend)} ${request.maxSpend.currency} approved; quote again`,
          { total, max_spend: request.maxSpend },
        );
      }
      if (!this.#vault.enabled) {
        throw new CommerceError('rail_unavailable', 'the card vault is not configured on this deployment: the checkout can be quoted and read, but not paid yet');
      }
      if (this.#vault.id !== 'crossmint') {
        throw new CommerceError('rail_unavailable', 'the card vault is not the one this store pays with; this store can only be paid with the card in the vault');
      }
      // A payment already submitted is never answered with a second allowance:
      // the same total on the same allowance may be answered again (a store
      // re-asks for payment after its billing form), a different total needs
      // the order read before anything else.
      const knownIntent = entry.orderIntent;
      const sameTotal = knownIntent !== undefined && knownIntent.total.currency === total.currency && knownIntent.total.units === total.units;
      if (entry.paymentSubmitted === true && knownIntent !== undefined && !sameTotal) {
        throw new CommerceError(
          'outcome_unknown',
          'the store asked for payment again at a different total after a payment was already submitted; read the order before trying anything else',
          { run_id: entry.runId, request_id: requestId },
        );
      }
      // The total the person approved is what their approval covers: a checkout
      // that states another total (a fee added at payment, a changed basket) is
      // a new consent, never charged on the old approval. The caller re-prices
      // the order and asks the person to approve the new total before anything
      // is prepared or submitted.
      if (entry.paymentSubmitted !== true) {
        const approved = request.approvedTotal ?? request.terms.total;
        if (total.currency !== approved.currency || compareMoney(total, approved) !== 0) {
          throw new CommerceError(
            'approval_changed',
            `the store's total is now ${formatMoney(total)} ${total.currency}, not the ${formatMoney(approved)} ${approved.currency} the person approved; the new total needs their approval before it is charged`,
            { total, approved },
          );
        }
      }
      // A payment already submitted may still be charging. It is never
      // submitted again, whether the store asks at the same total or another.
      if (paymentWasSubmitted(entry)) {
        throw new CommerceError(
          'outcome_unknown',
          knownIntent !== undefined && !sameTotal
            ? 'the store asked for payment again at a different total after a payment was already submitted; read the order before trying anything else'
            : 'a payment was already submitted for this checkout; read the order before trying anything else',
          { run_id: entry.runId, request_id: requestId },
        );
      }
      // Every payment, including a retry of a saved allowance, goes through the
      // vault again before anything is submitted. That rechecks the allowance
      // is ready and that this order, this person and this total still have
      // consent, and it refuses an allowance that already has a charge in
      // flight. A saved id is not paid on its own.
      const merchantUrl = payment.merchant?.url ?? url;
      const prepared = await this.#vault.prepare(
        {
          domain: new URL(merchantUrl).hostname,
          merchantName: payment.merchant?.name ?? new URL(url).hostname,
          countryCode: payment.merchant?.countryCode ?? 'US',
          pageUrl: url,
          total,
          lineItems: [{ title: request.terms.title, quantity: request.terms.quantity, unitAmount: formatMoney(request.terms.unitPrice) }],
          userRefHash: request.userRefHash,
          // Paid through Agent Checkouts: Crossmint pays with the order intent
          // itself and can use the encrypted-card rail inside its vault without
          // a key of ours. The vault still requires the signed consent below;
          // checkout does not skip it.
          checkout: true,
          // The order and its terms the consent must match: a consent for
          // another order, another person or earlier terms covers nothing here.
          ...(request.orderId === undefined ? {} : { orderId: request.orderId }),
          ...(request.termsHash === undefined ? {} : { termsHash: request.termsHash }),
          // The person's signed consent to this exact order's total: a store
          // whose card rail would otherwise ask for its own verification does
          // not ask again while that consent covers this total.
          ...(request.cardConsent === undefined ? {} : { cardConsent: request.cardConsent }),
        },
        request.maxSpend,
        // One allowance per order: a retry, a new checkout run or a restart
        // resumes the order's allowance instead of minting a second one.
        request.orderId ?? `crossmint_${entry.runId}`,
      );
      const orderIntentId = prepared.transactionId;
      entry.orderIntent = { requestId, id: orderIntentId, total };
      if (prepared.nextAction === 'verification_required' || prepared.nextAction === 'card_allowance_pending') {
        throw new CommerceError(
          'approval_required',
          prepared.reason ?? 'the person must approve this card allowance with their passkey before the checkout can be paid',
          {
            order_intent_id: prepared.transactionId,
            next_action: prepared.nextAction,
            verification_kind: 'card_allowance',
            total,
          },
        );
      }
      if (prepared.nextAction !== 'payment_ready') {
        throw new CommerceError('approval_required', 'the card vault has not released the payment yet', {
          order_intent_id: prepared.transactionId,
          next_action: prepared.nextAction,
          total,
        });
      }
      // A lease lost while this checkout was preparing must not submit. Once the
      // payment has gone out, a lost lease is an unknown outcome, not a retry.
      if (request.abort?.() && !paymentWasSubmitted(entry)) {
        throw new CommerceError('conflict', 'this payment lost its lease before the store was charged; call pay-vault again. Nothing was charged by this attempt.', {
          lease_lost: true,
        });
      }
      // Mark the run before the answer leaves: a timeout may still have been accepted,
      // and a run that may have charged must never be replaced by a second checkout.
      const wasSubmitted = paymentWasSubmitted(entry);
      entry.paymentSubmitted = true;
      try {
        await this.#client.payWithOrderIntent(userId, entry.runId, requestId, orderIntentId);
      } catch (error) {
        // A definite refusal means this answer was not accepted; an ambiguous
        // timeout keeps the mark. An earlier submission is never rolled back,
        // and a consent spent on this allowance is never released when the
        // charge outcome is unknown: releasing it would let a second charge
        // through on a payment that may already have landed.
        if (error instanceof CommerceError && error.code !== 'outcome_unknown') entry.paymentSubmitted = wasSubmitted;
        throw error;
      }
      entry.answered.add(requestId);
      run = await this.#waitFor(userId, entry.runId, deadline, (current) => {
        if (isFinalCheckout(current.status)) return true;
        if (current.status !== 'awaiting_input') return false;
        const id = current.requiredAction?.requestId;
        return id !== undefined && id !== requestId && !entry.answered.has(id);
      }, true);
      if (run.status === 'succeeded') return this.#placed(run, url, entry.runId, entry.orderIntent?.id);
      if (isFinalCheckout(run.status)) throw this.#finalError(run, entry.runId, entry.paymentSubmitted === true);
      if (run.status === 'awaiting_input' && isFormInteraction(run.requiredAction?.request?.interaction)) {
        run = await this.#advance(userId, entry, deadline);
        if (run.status === 'succeeded') return this.#placed(run, url, entry.runId, entry.orderIntent?.id);
        if (isFinalCheckout(run.status)) throw this.#finalError(run, entry.runId, entry.paymentSubmitted === true);
      }
    }
    throw new CommerceError('outcome_unknown', 'the checkout is still running; read the order again before trying anything else', {
      run_id: entry.runId,
    });
  }

  /** Agent Checkouts reports a receipt, not shipping; the order is placed when startOrder returns. */
  async getStatus(_ref: MerchantOrderRef, _context: MerchantContext): Promise<MerchantStatus | null> {
    return null;
  }

  /**
   * Answer a checkout question whose protected field the person filled in on
   * Bailey's page: Crossmint collected the value itself and the page holds only
   * the reference, which is all this server sends back. The same run resumes
   * and its payment finishes after the store accepts the answer.
   */
  async submitProtectedInput(
    userId: string,
    runId: string,
    requestId: string,
    answers: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const entry = [...this.#runs.values()].find((candidate) => candidate.runId === runId);
    await this.#client.answerForm(userId, runId, requestId, answers);
    if (entry !== undefined) entry.answered.add(requestId);
  }

  #key(context: MerchantContext, itemId: string): string {
    return `${context.userId}:${itemId}`;
  }

  #remember(key: string, entry: RunEntry): void {
    this.#runs.set(key, entry);
    if (this.#runs.size > 200) {
      const oldest = this.#runs.keys().next().value;
      if (oldest !== undefined) this.#runs.delete(oldest);
    }
  }

  async #profileFor(userId: string): Promise<string> {
    const known = this.#profiles.get(userId);
    if (known !== undefined) return known;
    let profileId: string;
    try {
      profileId = (await this.#client.createBrowserProfile(userId, 'Bailey shopping profile')).id;
    } catch (error) {
      if (!(error instanceof CommerceError) || error.code !== 'conflict') throw error;
      const existing = await this.#client.listBrowserProfiles(userId);
      const first = existing[0];
      if (!first) throw new CommerceError('store_unavailable', 'the checkout has a browser profile for this user but did not list it');
      profileId = first.id;
    }
    this.#profiles.set(userId, profileId);
    if (this.#profiles.size > 500) {
      const oldest = this.#profiles.keys().next().value;
      if (oldest !== undefined) this.#profiles.delete(oldest);
    }
    return profileId;
  }

  /**
   * Read the run until it needs the person (a payment request, or a form we
   * cannot answer), or ends. Forms we can answer are answered on the way.
   */
  async #advance(userId: string, entry: RunEntry, deadline: number): Promise<CrossmintCheckoutRun> {
    let run = await this.#client.getCheckout(userId, entry.runId);
    for (let step = 0; step < 12; step += 1) {
      if (isFinalCheckout(run.status)) return run;
      if (run.status !== 'awaiting_input') {
        run = await this.#waitFor(userId, entry.runId, deadline, (current) => current.status !== 'queued' && current.status !== 'running', entry.paymentSubmitted === true, run);
        continue;
      }
      const action = run.requiredAction;
      const interaction = action?.request?.interaction;
      const requestId = action?.requestId;
      if (!action || !requestId || !interaction) {
        throw new CommerceError('store_unavailable', 'the checkout is waiting for an answer it did not describe', { run_id: entry.runId });
      }
      if (entry.answered.has(requestId)) {
        run = await this.#waitFor(userId, entry.runId, deadline, (current) => {
          if (isFinalCheckout(current.status)) return true;
          if (current.status !== 'awaiting_input') return false;
          const id = current.requiredAction?.requestId;
          return id !== undefined && id !== requestId && !entry.answered.has(id);
        }, entry.paymentSubmitted === true, run);
        continue;
      }
      if (isPaymentInteraction(interaction)) return run;
      if (!isFormInteraction(interaction)) {
        throw new CommerceError('merchant_unsupported', `the checkout asked for ${interaction.kind}, which this integration does not answer`, {
          run_id: entry.runId,
          request_id: requestId,
        });
      }
      const plan = planForm(interaction, entry.details);
      if (plan.protectedFields.length > 0) {
        const asked = `${action.request?.question ?? ''} ${plan.protectedFields.map((field) => field.label ?? '').join(' ')}`.trim();
        // A store that asks for a one-time code or password right after the card
        // payment was submitted is often reporting the decline in its own words:
        // those words are surfaced as the payment failing instead of being hidden
        // behind a sign-in ask.
        if (entry.paymentSubmitted === true && paymentWasDeclined(asked)) {
          throw new CommerceError('payment_failed', `the store says the payment did not go through: ${action.request?.question?.trim() || asked || 'the card payment was declined'}`, {
            run_id: entry.runId,
            request_id: requestId,
            code: 'merchant.payment_declined',
          });
        }
        if (entry.paymentSubmitted === true) {
          // The bank's one-time code after the card payment was submitted: the
          // person types it into Crossmint's own protected input on Bailey's
          // page, so the code never reaches this server; Crossmint gives the
          // page a reference and the same checkout resumes with it. The order
          // stays open until the code is entered or the question expires.
          const question = action.request?.question?.trim() || null;
          const fields = interaction.fields ?? plan.protectedFields;
          throw new CommerceError(
            'approval_required',
            question ?? 'the store’s bank asked for a one-time verification code after the card payment was submitted; the person enters it on Bailey’s page and the payment finishes after that',
            {
              run_id: entry.runId,
              request_id: requestId,
              next_action: 'protected_input',
              ...(question === null ? {} : { question }),
              fields: fields.map((field) => fieldDescriptor(field, plan.protectedFields.includes(field))),
              protected_keys: plan.protectedFields.map((field) => field.key),
              known_answers: plan.answers,
              expires_at: action.request?.expiresAt ?? action.expiresAt ?? null,
            },
          );
        }
        throw new CommerceError('merchant_blocked', 'the store asked for a password or one-time code; the person must sign in there themselves', {
          run_id: entry.runId,
          request_id: requestId,
          next_action: 'sign_in_required',
          fields: plan.protectedFields.map(fieldSummary),
        });
      }
      if (plan.missing.length > 0) {
        const labels = plan.missing.map((field) => field.label ?? field.key);
        const asked = `${action.request?.question ?? ''} ${labels.join(' ')}`.trim();
        const choices = plan.missing.flatMap((field) => optionsOf(field).map((option) => ({ value: option.value, label: option.label ?? option.value })));
        const question = action.request?.question?.trim() ?? null;
        // The checkout itself says the card payment was not accepted and asks how
        // to proceed: the person chooses another try, another card or another way.
        // The store's own link is handed over for a person who would rather pay
        // there themselves.
        if (entry.paymentSubmitted === true && choices.length > 0 && paymentWasDeclined(asked)) {
          const said = declineMessageOf(question);
          const expiresAt = action.request?.expiresAt ?? action.expiresAt ?? null;
          throw new CommerceError('invalid_input', question ?? 'the card payment was rejected', {
            run_id: entry.runId,
            request_id: requestId,
            missing: plan.missing.map((field) => field.key),
            fields: plan.missing.map(fieldSummary),
            ...(question === null ? {} : { question }),
            ...(said === null ? {} : { decline_message: said }),
            payment_declined: true,
            choices,
            handoff_url: entry.startUrl,
            ...(expiresAt === null ? {} : { expires_at: expiresAt }),
          });
        }
        throw new CommerceError(
          'invalid_input',
          `the store's checkout asks for ${labels.join(', ')}: quote again with answers { ${plan.missing.map((field) => `"${field.key}": "..."`).join(', ')} }`,
          {
            run_id: entry.runId,
            request_id: requestId,
            missing: plan.missing.map((field) => field.key),
            fields: plan.missing.map(fieldSummary),
            ...(action.request?.question ? { question: action.request.question } : {}),
          },
        );
      }
      await this.#client.answerForm(userId, entry.runId, requestId, plan.answers);
      entry.answered.add(requestId);
      run = await this.#waitFor(userId, entry.runId, deadline, (current) => {
        if (isFinalCheckout(current.status)) return true;
        if (current.status !== 'awaiting_input') return false;
        const id = current.requiredAction?.requestId;
        return id !== undefined && id !== requestId && !entry.answered.has(id);
      }, entry.paymentSubmitted === true, run);
    }
    return run;
  }

  /**
   * Poll until `until` holds. Once a payment has been submitted a timeout is an
   * unknown outcome, not a failure: the checkout may still charge and place the
   * order, so the caller must read it again rather than start over.
   */
  async #waitFor(
    userId: string,
    runId: string,
    deadline: number,
    until: (run: CrossmintCheckoutRun) => boolean,
    pending = false,
    known?: CrossmintCheckoutRun,
  ): Promise<CrossmintCheckoutRun> {
    let run = known ?? await this.#client.getCheckout(userId, runId);
    while (!until(run)) {
      if (Date.now() >= deadline) {
        if (pending) {
          throw new CommerceError(
            'outcome_unknown',
            'the checkout is still running after the payment was submitted; read the order again before trying anything else',
            { run_id: runId, status: run.status },
          );
        }
        // The run is still preparing: it stays in #runs, and quoting the same
        // item and delivery (or passing its run_id) reads the same run again.
        throw new CommerceError('store_unavailable', 'the checkout is still preparing; quote the same item and delivery again to keep reading it', {
          run_id: runId,
          status: run.status,
          pending: true,
          next_step: 'The store is still preparing this checkout. Call quote again with the same item and delivery (or pass run_id) to continue reading the same checkout; do not start a new one.',
        });
      }
      await sleep(this.#pollMs);
      run = await this.#client.getCheckout(userId, runId);
    }
    return run;
  }

  #requireCardPayment(payment: CrossmintPaymentInteraction, runId: string): void {
    if (payment.method !== 'card') {
      throw new CommerceError('merchant_unsupported', `this store's checkout asks for ${payment.method}, which this integration does not pay`, {
        run_id: runId,
        method: payment.method,
      });
    }
  }

  #money(payment: CrossmintPaymentInteraction, message: string): Money {
    const amount = payment.amount;
    if (!amount || typeof amount.value !== 'string' || typeof amount.currency !== 'string') {
      throw new CommerceError('store_unavailable', message);
    }
    const currency = amount.currency.toUpperCase();
    if (!isCurrency(currency) || currency === 'USDC') {
      throw new CommerceError('merchant_unsupported', `this store prices in ${currency}; only NGN and USD are supported`, {
        currency,
      });
    }
    try {
      return parseMoney(amount.value, currency);
    } catch {
      throw new CommerceError('store_unavailable', `the checkout stated an amount this system cannot read: ${amount.value} ${currency}`);
    }
  }

  #termsFromPayment(request: QuoteRequest, payment: CrossmintPaymentInteraction, details: CheckoutDetails): QuoteTerms {
    const total = this.#money(payment, 'the checkout did not state an amount');
    const currency = total.currency;
    const zero: Money = { currency, units: 0 };
    const lines = (payment.amount?.breakdown ?? []).filter((line) => typeof line.amount === 'string');
    const itemLine = lines.find((line) => line.kind === 'item' && typeof line.amount === 'string');
    const lineMoney = (line: { amount?: string } | undefined): Money | null => {
      if (!line?.amount) return null;
      try {
        const parsed = parseMoney(line.amount.replace(/^-/, ''), currency);
        return line.amount.startsWith('-') ? null : parsed;
      } catch {
        return null;
      }
    };
    const itemTotal = lineMoney(itemLine);
    const quantity = Math.max(1, Math.trunc(Number(itemLine?.quantity ?? request.quantity) || request.quantity || 1));
    const subtotal = itemTotal ?? total;
    const unitPrice = itemTotal && quantity > 1
      ? moneyFromUnits(Math.max(1, Math.round(itemTotal.units / quantity)), currency)
      : subtotal;
    const delivery = lineMoney(lines.find((line) => line.kind === 'shipping')) ?? zero;
    const other = lines
      .filter((line) => line.kind !== 'item' && line.kind !== 'shipping' && line.kind !== 'discount' && line.kind !== 'credit')
      .map((line) => lineMoney(line))
      .filter((money): money is Money => money !== null);
    const now = this.#now();
    const title = itemLine?.label?.trim() || new URL(request.itemId.slice(CROSSMINT_ITEM_PREFIX.length)).pathname.split('/').filter(Boolean).pop() || 'Store order';
    const summary = request.delivery.type === 'address'
      ? `${request.delivery.address.city}, ${request.delivery.address.state}`
      : `${request.delivery.coordinates.latitude.toFixed(4)}, ${request.delivery.coordinates.longitude.toFixed(4)}`;
    return {
      merchant: this.id,
      itemId: request.itemId,
      title,
      quantity,
      unitPrice,
      subtotal,
      fees: { delivery, service: zero, other },
      total,
      totalIsFinal: payment.amount?.kind === 'exact',
      paymentMethod: 'vaulted_card',
      mode: 'handoff',
      delivery: { summary, targetHash: hashTerms(request.delivery) },
      createdAt: now,
      expiresAt: now + this.#quoteTtlSeconds * 1000,
    };
  }

  #placed(run: CrossmintCheckoutRun, url: string, runId: string, orderIntentId?: string): MerchantOrderRef {
    const receipt = run.result?.purchase?.receipt;
    const merchantOrderId = receipt?.merchantOrderId?.trim() || runId;
    const summary = run.result?.summary?.trim();
    return {
      merchantOrderId,
      url,
      ...(orderIntentId ? { orderIntentId } : {}),
      ...(summary ? { reply: summary } : {}),
    };
  }

  #finalError(run: CrossmintCheckoutRun, runId: string, paid = false): CommerceError {
    if (run.status === 'blocked') {
      const code = run.result?.code ?? 'merchant.no_safe_path';
      const summary = run.result?.summary?.trim();
      const message = summary || `the checkout stopped safely (${code})`;
      if (code === 'policy.max_cost_exceeded') {
        return new CommerceError('spend_cap', message, { run_id: runId, code });
      }
      if (code === 'merchant.payment_declined') {
        return new CommerceError('payment_failed', message, { run_id: runId, code });
      }
      if (code === 'merchant.human_verification_required' || code === 'merchant.access_blocked') {
        if (paid && paymentWasDeclined(message)) {
          return new CommerceError('payment_failed', `the store says the payment did not go through: ${message}`, { run_id: runId, code });
        }
        return new CommerceError('merchant_blocked', paid
          ? `${message} (the card payment had already been submitted; the store may have declined it or may want the account signed in)`
          : message, { run_id: runId, code, next_action: 'person_must_complete' });
      }
      if (code === 'merchant.checkout_error') {
        return new CommerceError('store_unavailable', message, { run_id: runId, code });
      }
      return new CommerceError('merchant_unsupported', message, { run_id: runId, code });
    }
    if (run.status === 'failed') {
      const reason = run.reason ?? 'runtime_error';
      if (reason === 'input_expired') {
        return new CommerceError('quote_expired', 'the checkout question expired before it was answered; quote again', { run_id: runId, reason });
      }
      if (reason === 'reconciliation_required') {
        return new CommerceError('outcome_unknown', 'the checkout stopped during a step that can have an effect at the store; check the order with the store before buying again', {
          run_id: runId,
          reason,
        });
      }
      return new CommerceError('store_unavailable', `the checkout failed (${reason})`, { run_id: runId, reason });
    }
    if (run.status === 'cancelled') {
      return new CommerceError(
        'conflict',
        paid
          ? 'the checkout was cancelled after the payment was submitted; check the order before buying again'
          : 'the checkout was cancelled; quote again to start a new one',
        { run_id: runId },
      );
    }
    return new CommerceError('store_unavailable', `the checkout ended as ${run.status}`, { run_id: runId });
  }
}
