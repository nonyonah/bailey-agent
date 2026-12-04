/**
 * VTpass, for the top-up itself.
 *
 * VTpass is Nigerian and states its prices in naira, so the amount a person approves
 * is the amount that leaves their wallet — there is no FX rate to move between the
 * quote and the payment. POST carries `api-key` and `secret-key`; GET carries
 * `api-key` and `public-key`. Both are secrets and live here only.
 *
 * Its answer needs reading, not trusting: `code: "000"` means the request was
 * processed, and only `content.transactions.status === "delivered"` means the airtime
 * arrived. `initiated` and `pending` are not success. Anything we cannot recognise is
 * `unknown` and belongs in requery — never `paid`, because airtime sent to the wrong
 * state cannot be called back.
 */
import { CommerceError } from '../core/errors.ts';
import { formatMoney } from '../core/money.ts';
import { DisabledBiller } from './types.ts';
import type { BillerPayment, BillerProvider, BillerRecipient, BillerSku } from './types.ts';

const LIVE = 'https://vtpass.com/api';
const SANDBOX = 'https://sandbox.vtpass.com/api';

export interface VtpassOptions {
  readonly apiKey: string;
  readonly secretKey: string;
  /** Requery uses the public key, not the secret. */
  readonly publicKey: string;
  /** `sandbox` reaches a separate environment that spends no real money. */
  readonly environment: 'sandbox' | 'live';
  readonly fetch?: typeof fetch;
}

interface VtpassBody {
  readonly code?: string;
  readonly response_description?: string;
  readonly requestId?: string;
  readonly amount?: number | string;
  readonly content?: {
    readonly transactions?: {
      readonly status?: string;
      readonly transactionId?: string;
      readonly product_name?: string;
    };
  };
}

/** The transaction state VTpass puts beside a processed request. */
function kindOf(body: VtpassBody): BillerPayment['kind'] {
  if (body.code !== '000') return 'unknown';
  const status = (body.content?.transactions?.status ?? '').toLowerCase();
  if (status === 'delivered') return 'paid';
  if (status === 'pending' || status === 'initiated') return 'pending';
  // A state we do not know is a state we cannot act on: requery decides.
  return 'unknown';
}

export class VtpassProvider implements BillerProvider {
  readonly id = 'vtpass' as const;
  readonly enabled = true;
  readonly #options: VtpassOptions;
  readonly #fetch: typeof fetch;

  constructor(options: VtpassOptions) {
    for (const [name, value] of [
      ['apiKey', options.apiKey],
      ['secretKey', options.secretKey],
      ['publicKey', options.publicKey],
    ] as const) {
      if (typeof value !== 'string' || value.length < 8) throw new Error(`a VTpass ${name} is required`);
    }
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  get #base(): string {
    return this.#options.environment === 'sandbox' ? SANDBOX : LIVE;
  }

  async #read(response: Response, what: string): Promise<VtpassBody> {
    const text = await response.text();
    if (!response.ok) {
      // A rejected request moved no money; a server error may have. The two are not
      // the same fact, and only one of them is safe to call failed.
      const code = response.status >= 500 ? 'outcome_unknown' : 'payment_failed';
      throw new CommerceError(code, `VTpass ${what} answered ${response.status}`, {
        provider: 'vtpass',
        status: response.status,
      });
    }
    try {
      return JSON.parse(text) as VtpassBody;
    } catch {
      throw new CommerceError('outcome_unknown', `VTpass ${what} answered with something other than JSON`, {
        provider: 'vtpass',
      });
    }
  }

  async pay(input: { sku: BillerSku; recipient: BillerRecipient }, idempotencyKey: string): Promise<BillerPayment> {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      throw new CommerceError('invalid_input', 'a request id is required to send a top-up');
    }
    const { sku, recipient } = input;
    const response = await this.#fetch(`${this.#base}/pay`, {
      method: 'POST',
      headers: {
        'api-key': this.#options.apiKey,
        'secret-key': this.#options.secretKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        // The caller's own reference, so a retry after an unanswered call is the same
        // transaction to VTpass rather than a second one.
        request_id: idempotencyKey,
        serviceID: sku.serviceId,
        billersCode: sku.account === 'smartcard' ? recipient.local : recipient.national,
        ...(sku.variationCode ? { variation_code: sku.variationCode } : {}),
        amount: formatMoney(sku.amount),
        phone: recipient.national,
      }),
    });
    const body = await this.#read(response, 'pay');
    const reference = body.content?.transactions?.transactionId ?? body.requestId ?? idempotencyKey;
    return { kind: kindOf(body), reference };
  }

  async status(reference: string, requestId: string): Promise<BillerPayment | null> {
    const query = new URLSearchParams({ request_id: requestId });
    const response = await this.#fetch(`${this.#base}/requery?${query.toString()}`, {
      method: 'GET',
      headers: {
        'api-key': this.#options.apiKey,
        'public-key': this.#options.publicKey,
        accept: 'application/json',
      },
    });
    const body = await this.#read(response, 'requery');
    return { kind: kindOf(body), reference: body.content?.transactions?.transactionId ?? reference };
  }
}

/** Off unless all three keys are configured. One missing key is a biller nobody can use. */
export function billerFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): BillerProvider {
  const apiKey = env.VTPASS_API_KEY;
  const secretKey = env.VTPASS_SECRET_KEY;
  const publicKey = env.VTPASS_PUBLIC_KEY;
  if (!apiKey || !secretKey || !publicKey) return new DisabledBiller();
  const environment = env.VTPASS_ENV === 'live' ? 'live' : 'sandbox';
  return new VtpassProvider({ apiKey, secretKey, publicKey, environment, fetch: fetchImpl });
}
