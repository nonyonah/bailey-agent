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
