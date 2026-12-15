/**
 * The browser half of paying with the card a person stored in the vault.
 *
 * A checkout is paid the way a person pays it: the card fields are filled in and
 * the store's own pay control is pressed. What goes into those fields is a
 * placeholder, never a card. The moment the page sends it to the store's payment
 * processor, one request is paused and turned into an approval the person gives
 * on their own device; when they approve, the processor's answer is replayed
 * into the paused request and the page carries on as if it had always had a card.
 *
 * Nothing here reads the card or its answer for a number: the reply is handed
 * straight back to the page, and the audit log records only which processor was
 * paused and how the person answered.
 */
import type { Request, Route } from 'playwright';
import type { Run } from './session.ts';
import { CommerceError } from '../core/errors.ts';
import type { Money } from '../core/money.ts';
import { injectCard, type InjectionReport } from './card.ts';
import type { PlaceholderCard } from '../payments/vault.ts';
import {
  recognizerFor,
  type CheckoutRecognizer,
  type ProcessorReply,
  type VaultAuthorization,
  type VaultCheckouts,
} from '../payments/vaultcheckout.ts';

/**
 * What goes into the card form: Stripe's published test card, which no processor
 * accepts as money. The real card is sent from the person's own device.
 */
export const VAULT_PLACEHOLDER: PlaceholderCard = {
  number: '4242424242424242',
  expMonth: '12',
  expYear: '2034',
  cvc: '123',
  injectionRef: 'agentcard-vault',
};

export interface VaultPayOptions {
  readonly run: Run;
  readonly checkouts: VaultCheckouts;
  /** The vault user whose stored card pays. */
  readonly user: string;
  /** What the person sees on the approval screen: the store. */
  readonly merchant: string;
  /** The amount the person approved, in the currency's smallest unit. */
  readonly total: Money;
  readonly title: string;
  /** How often the authorization is read while the person decides. */
  readonly pollMs?: number;
  /** How many reads to make before giving up on an answer. */
  readonly maxPolls?: number;
  readonly wait?: (ms: number) => Promise<void>;
}

/** What the caller tells the person: where to approve, and for how long. */
export interface VaultPayCapture {
  readonly authorizationId: string;
  readonly approvalUrl: string | null;
  readonly expiresAt: string | null;
  readonly amountDisplay: string | null;
}

export interface VaultPayDecision {
  readonly outcome: 'paid' | 'declined' | 'expired' | 'failed';
  readonly authorizationId: string;
  /** True only when the processor's answer was written back into the paused page. */
  readonly replayed: boolean;
  readonly chargedAmount: number | null;
  readonly chargedKind: string | null;
  readonly reason: string | null;
}

/** Headers that describe the placeholder request rather than the processor call. */
const DROPPED_HEADERS = new Set(['host', 'content-length', 'cookie', 'connection', 'accept-encoding']);

/** The request as Agentcard needs it: enough to send again, nothing of ours. */
export function capturableHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (DROPPED_HEADERS.has(name.toLowerCase())) continue;
    out[name.toLowerCase()] = value;
  }
  return out;
}

const PAY_CONTROLS = [
  'button:has-text("Pay now")',
  'button:has-text("Complete order")',
  'button:has-text("Place order")',
  'button:has-text("Confirm and pay")',
  'button:has-text("Pay ")',
  'button[type="submit"]:has-text("Pay")',
];

/** Press the merchant's own pay control. Returns false when the page offers none. */
async function pressPay(run: Run): Promise<string | null> {
  for (const selector of PAY_CONTROLS) {
    const control = run.page.locator(selector).first();
    if ((await control.count().catch(() => 0)) === 0) continue;
    if (!(await control.isVisible().catch(() => false))) continue;
    await control.click({ timeout: 8_000 }).catch(() => undefined);
    await run.audit('vault_pay_pressed', { control: selector });
    return selector;
  }
  return null;
}

export class VaultPay {
  readonly #options: VaultPayOptions;
  readonly #captured: Promise<VaultPayCapture>;
  readonly #decision: Promise<VaultPayDecision>;
  #resolveCapture!: (capture: VaultPayCapture) => void;
  #rejectCapture!: (error: unknown) => void;
  #resolveDecision!: (decision: VaultPayDecision) => void;
  #recognizers: readonly CheckoutRecognizer[] | null = null;
  #handled = false;
  #submitted = false;

  constructor(options: VaultPayOptions) {
    this.#options = options;
    this.#captured = new Promise<VaultPayCapture>((resolve, reject) => {
      this.#resolveCapture = resolve;
      this.#rejectCapture = reject;
    });
    this.#decision = new Promise<VaultPayDecision>((resolve) => {
      this.#resolveDecision = resolve;
    });
    // Both settle in the background; a caller that has not asked yet must not crash us.
    this.#captured.catch(() => undefined);
  }

  /** Start watching for the processor request. Call before anything is typed. */
  async watch(): Promise<readonly CheckoutRecognizer[]> {
    const recognizers = await this.#options.checkouts.recognizers();
    if (recognizers.length === 0) {
      throw new CommerceError('merchant_unsupported', 'the vault recognises no payment processor it can pause');
    }
    this.#recognizers = recognizers;
    for (const recognizer of recognizers) {
      await this.#options.run.page.route(recognizer.pattern, (route, request) =>
        this.#intercept(route, request, recognizer));
    }
    await this.#options.run.audit('vault_watch', { processors: recognizers.map((entry) => entry.psp).join(',') });
    return recognizers;
  }

  /** Fill the placeholder card and press the merchant's pay control. */
  async pay(): Promise<InjectionReport> {
    if (this.#submitted) throw new Error('the vault payment has already been submitted');
    this.#submitted = true;
    const injection = await injectCard(this.#options.run, VAULT_PLACEHOLDER);
    const pressed = await pressPay(this.#options.run);
    if (!pressed) {
      throw new CommerceError('merchant_unsupported', 'this checkout has no pay control to press; pay it by transfer or hand it to the person');
    }
    return injection;
  }

  /** Resolves when the processor request was paused and the approval exists. */
  captured(): Promise<VaultPayCapture> {
    return this.#captured;
  }

  /** Resolves when the person answered and the answer was (or could not be) replayed. */
  decision(): Promise<VaultPayDecision> {
    return this.#decision;
  }

  async #intercept(route: Route, request: Request, recognizer: CheckoutRecognizer): Promise<void> {
    if (this.#handled) {
      await route.continue().catch(() => undefined);
      return;
    }
    this.#handled = true;
    const { run, checkouts, total, merchant, user, title } = this.#options;
    const url = request.url();
    const matched = recognizerFor(this.#recognizers ?? [recognizer], url) ?? recognizer;

    try {
      const created = await checkouts.create({
        user,
        merchant,
        checkoutOrigin: new URL(run.page.url()).origin,
        amount: total.units,
        currency: total.currency.toLowerCase(),
        psp: matched.psp,
        request: {
          url,
          method: request.method(),
          headers: capturableHeaders(await request.allHeaders()),
          ...(request.postData() === null ? {} : { body: request.postData() as string }),
        },
        lineItems: [{ title, quantity: 1, unitAmount: total.units }],
      });
      await run.audit('vault_paused', { psp: matched.psp, authorization: created.id });
      this.#resolveCapture({
        authorizationId: created.id,
        approvalUrl: created.approvalUrl,
        expiresAt: created.approvalExpiresAt,
        amountDisplay: created.amountDisplay,
      });
      const answer = await this.#awaitDecision(created);
      if (answer.outcome === 'paid' && answer.response) {
        const origin = request.headers()['origin'];
        await route.fulfill({
          status: answer.response.status,
          headers: {
            ...answer.response.headers,
            ...(origin
              ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' }
              : {}),
          },
          body: answer.response.body,
        });
        await run.audit('vault_replayed', { authorization: created.id, status: answer.response.status });
        this.#resolveDecision({
          outcome: 'paid',
          authorizationId: created.id,
          replayed: true,
          chargedAmount: answer.chargedAmount,
          chargedKind: answer.chargedKind,
          reason: null,
        });
        return;
      }
      await route.abort().catch(() => undefined);
      this.#resolveDecision({
        outcome: answer.outcome,
        authorizationId: created.id,
        replayed: false,
        chargedAmount: answer.chargedAmount,
        chargedKind: answer.chargedKind,
        reason: answer.reason ?? (answer.outcome === 'paid' ? 'the vault approved but returned no processor answer' : null),
      });
    } catch (error) {
      await route.abort().catch(() => undefined);
      const failure = error instanceof CommerceError
        ? error
        : new CommerceError('rail_unavailable', error instanceof Error ? error.message : 'the vault payment could not be made');
      await run.audit('vault_payment_failed', { reason: failure.code });
      this.#rejectCapture(failure);
      this.#resolveDecision({
        outcome: 'failed',
        authorizationId: '',
        replayed: false,
        chargedAmount: null,
        chargedKind: null,
        reason: failure.message,
      });
    }
  }

  async #awaitDecision(created: VaultAuthorization): Promise<{
    outcome: 'paid' | 'declined' | 'expired' | 'failed';
    response: ProcessorReply | null;
    chargedAmount: number | null;
    chargedKind: string | null;
    reason: string | null;
  }> {
    const pollMs = this.#options.pollMs ?? 2_000;
    const maxPolls = this.#options.maxPolls ?? 480;
    const wait = this.#options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let current = created;
    for (let polls = 0; current.status === 'awaiting_approval' && polls < maxPolls; polls += 1) {
      await wait(pollMs);
      current = await this.#options.checkouts.read(created.id);
    }
    const base = {
      chargedAmount: current.chargedAmount,
      chargedKind: current.chargedKind,
      response: null as ProcessorReply | null,
      reason: null as string | null,
    };
    if (current.status === 'approved') {
      if (current.response) return { outcome: 'paid', ...base, response: current.response };
      return { outcome: 'failed', ...base, reason: 'the vault approved but returned no processor answer' };
    }
    if (current.status === 'declined') {
      return { outcome: 'declined', ...base, reason: current.reason ?? 'the person declined the payment' };
    }
    if (current.status === 'expired' || current.status === 'awaiting_approval') {
      return { outcome: 'expired', ...base, reason: 'nobody approved within the time the vault allows' };
    }
    return { outcome: 'failed', ...base, reason: `the vault answered ${current.status}` };
  }
}
