/**
 * What a Nomba or Paystack checkout says, read from the status their own page polls.
 *
 * Neither call takes a card, a CVV, or a merchant secret. A missing order is
 * pending, not a failure: absence is not the page saying the payment failed.
 */
export type PaymentVerdict = 'paid' | 'failed' | 'pending';

const PAYMENT_HOSTS = new Set([
  'checkout.paystack.com',
  'paystack.com',
  'standard.paystack.co',
  'checkout.nomba.com',
  'pay.nomba.com',
]);

export function paymentWatchUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && PAYMENT_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function paymentVerdict(message: string): PaymentVerdict {
  const flat = message.replace(/\s+/g, ' ').trim();
  if (/\b(payment successful|transaction successful|payment received|payment confirmed|fully paid)\b/i.test(flat)) return 'paid';
  if (/\b(payment failed|failed payment|transaction failed|payment unsuccessful|unsuccessful|payment declined|payment cancelled|payment canceled|abandoned)\b/i.test(flat)) return 'failed';
  return 'pending';
}

export async function readPaymentPage(url: string, fetchImpl: typeof fetch = fetch): Promise<{ verdict: PaymentVerdict; evidence: string }> {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  if (!paymentWatchUrl(url)) return { verdict: 'pending', evidence: 'that page is not a Nomba or Paystack checkout' };
  if (host.endsWith('paystack.com') || host.endsWith('paystack.co')) return readPaystack(parsed, fetchImpl);
  return readNomba(parsed, fetchImpl);
}

async function readPaystack(parsed: URL, fetchImpl: typeof fetch): Promise<{ verdict: PaymentVerdict; evidence: string }> {
  const code = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
  if (code === '') return { verdict: 'pending', evidence: 'the Paystack link has no checkout code' };
  const response = await fetchImpl(`https://api.paystack.co/transaction/verify_access_code/${encodeURIComponent(code)}`, {
    headers: { accept: 'application/json' },
  });
  const payload = await response.json().catch(() => null) as { status?: unknown; message?: unknown; data?: { status?: unknown } } | null;
  const status = text(payload?.data?.status) || text(payload?.message);
  const verdict = paystackVerdict(status);
  return { verdict, evidence: `Paystack said ${status || 'nothing'}.`.slice(0, 400) };
}

async function readNomba(parsed: URL, fetchImpl: typeof fetch): Promise<{ verdict: PaymentVerdict; evidence: string }> {
  const id = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
  if (id === '') return { verdict: 'pending', evidence: 'the Nomba link has no order id' };
  const response = await fetchImpl(`https://api.nomba.com/v1/checkout/order/${encodeURIComponent(id)}`, {
    headers: { accept: 'application/json' },
  });
  const payload = await response.json().catch(() => null) as { message?: unknown; description?: unknown; data?: { message?: unknown } } | null;
  const message = text(payload?.data?.message) || text(payload?.message) || text(payload?.description);
  if (/unable to find order/i.test(message)) return { verdict: 'pending', evidence: 'Nomba has no order for that checkout yet.' };
  return { verdict: paymentVerdict(message), evidence: `Nomba said ${message || 'nothing'}.`.slice(0, 400) };
}

/** The order id a Nomba checkout link carries, or null when it carries none. */
export function nombaCheckoutId(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'checkout.nomba.com' && host !== 'pay.nomba.com') return null;
    const id = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
    return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The checkout code a Paystack hosted checkout link carries, or null when it carries none. */
export function paystackCheckoutCode(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== 'checkout.paystack.com') return null;
    const code = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
    return /^[A-Za-z0-9]{6,64}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** What a Nomba checkout order states about itself. */
export interface NombaCheckout {
  readonly orderId: string;
  readonly orderReference: string;
  readonly amount: string;
  readonly currency: string;
  readonly businessName: string;
  readonly allowedPaymentModes: readonly string[];
}

/** The bank account a Nomba checkout gives the person to transfer to. */
export interface NombaTransferDetails {
  readonly bank: string;
  readonly accountName: string;
  readonly accountNumber: string;
  readonly amount: string;
  readonly currency: string;
  readonly reference: string;
  readonly businessName: string;
}

/**
 * Read the order a Nomba checkout link names. The checkout page itself reads
 * this same public endpoint; nothing here needs a merchant secret or a card.
 */
export async function readNombaCheckout(url: string, fetchImpl: typeof fetch = fetch): Promise<NombaCheckout | null> {
  const id = nombaCheckoutId(url);
  if (id === null) return null;
  const response = await fetchImpl(`https://api.nomba.com/v1/checkout/order/${encodeURIComponent(id)}`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => null) as {
    data?: {
      order?: { orderId?: unknown; orderReference?: unknown; amount?: unknown; currency?: unknown; businessName?: unknown };
      allowedPaymentModes?: unknown;
    };
  } | null;
  const order = payload?.data?.order;
  if (!order || typeof order.orderId !== 'string') return null;
  const modes = Array.isArray(payload?.data?.allowedPaymentModes)
    ? payload.data.allowedPaymentModes.filter((mode): mode is string => typeof mode === 'string')
    : [];
  return {
    orderId: order.orderId,
    orderReference: text(order.orderReference),
    amount: text(order.amount),
    currency: text(order.currency) || 'NGN',
    businessName: text(order.businessName),
    allowedPaymentModes: modes,
  };
}

/**
 * Read the account details the Nomba checkout page shows for a transfer. The
 * account is Nomba's own temporary one for this checkout, never invented here.
 */
export async function readNombaTransfer(url: string, fetchImpl: typeof fetch = fetch): Promise<NombaTransferDetails | null> {
  const checkout = await readNombaCheckout(url, fetchImpl);
  if (checkout === null) return null;
  const response = await fetchImpl(`https://api.nomba.com/v1/checkout/get-checkout-kta/${encodeURIComponent(checkout.orderId)}`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => null) as {
    data?: { accountNumber?: unknown; accountName?: unknown; bankName?: unknown };
  } | null;
  const accountNumber = text(payload?.data?.accountNumber).replace(/\s+/g, '');
  const accountName = text(payload?.data?.accountName);
  const bank = text(payload?.data?.bankName);
  if (!/^\d{6,14}$/.test(accountNumber) || accountName === '' || bank === '') return null;
  return {
    bank,
    accountName,
    accountNumber,
    amount: checkout.amount,
    currency: checkout.currency,
    reference: checkout.orderReference,
    businessName: checkout.businessName,
  };
}

/** The bank account a Paystack checkout page states for a transfer. */
export interface PaystackTransferDetails {
  readonly bank: string;
  readonly accountName: string;
  readonly accountNumber: string;
  readonly amount: string;
  readonly reference: string;
}

/**
 * Read the transfer account off a Paystack checkout page's own text. Only what
 * the page states is returned: a page that does not state all of it gives null,
 * never a guessed bank or account.
 */
export function paystackTransferFromText(text: string): PaystackTransferDetails | null {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter((line) => line !== '');
  const after = (label: RegExp): string => {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const match = label.exec(line);
      if (!match) continue;
      const rest = line.slice(match.index + match[0].length).replace(/^[:\-–\s]+/, '').trim();
      if (rest !== '' && !label.test(rest)) return rest;
      const next = lines[index + 1] ?? '';
      if (next !== '' && !label.test(next)) return next;
    }
    return '';
  };
  const accountNumber = after(/(?:account\s*(?:number|no\.?)|acct\s*(?:number|no\.?))/i).replace(/\D+/g, '');
  if (!/^\d{10}$/.test(accountNumber)) return null;
  const bank = [after(/bank\s*name/i), after(/^bank$/i), after(/^bank\b/i)]
    .find((value) => value !== '' && !/transfer|account|card|pay|number|name/i.test(value)) ?? '';
  const accountName = after(/account\s*name|account\s*holder|beneficiary/i);
  const amountText = after(/amount|total/i);
  const amountMatch = /₦?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/.exec(amountText)
    ?? /₦\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/.exec(text);
  const amount = amountMatch ? amountMatch[1]!.replace(/,/g, '') : '';
  if (bank === '' || accountName === '' || amount === '') return null;
  const reference = after(/reference|narration/i);
  return { bank, accountName, accountNumber, amount, reference };
}

const PAYSTACK_FAILED = new Set(['failed', 'abandoned', 'reversed', 'cancelled', 'canceled', 'declined', 'expired', 'error']);

function paystackVerdict(status: string): PaymentVerdict {
  const value = status.trim().toLowerCase();
  if (value === 'success' || value === 'successful') return 'paid';
  if (PAYSTACK_FAILED.has(value)) return 'failed';
  return paymentVerdict(status);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
