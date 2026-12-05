import { createHmac } from 'node:crypto';
const base = 'http://127.0.0.1:8787';
const key = process.env.BAILEY_API_KEY ?? '';
const userRef = 'photon:+2349114109308';
const headers = { 'x-api-key': key, 'content-type': 'application/json', 'x-client': 'bailey' };
const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
};

const found = await call('POST', '/v1/search', { query: 'notebook', limit: 3, user_ref: userRef });
const item = found.body.items?.[0];
console.log('search', found.status, item?.title?.slice(0, 40), item?.price?.amount);
if (!item) process.exit(1);

const quote = await call('POST', '/v1/quote', {
  item_id: item.id, user_ref: userRef, mode: 'browser', quantity: 1,
  delivery: { type: 'coordinates', latitude: 6.5244, longitude: 3.3792 },
});
console.log('quote', quote.status, quote.body.total?.amount ?? quote.body.error, quote.body.mode ?? '');
if (quote.status !== 200) process.exit(1);

const order = await call('POST', '/v1/orders', {
  quote_id: quote.body.quote_id, mode: 'browser', user_ref: userRef,
  max_spend: { amount: quote.body.total.amount, currency: 'NGN' },
  idempotency_key: `live-card-${Date.now()}`,
});
console.log('order', order.status, order.body.order_id ?? order.body.error, order.body.status ?? '', order.body.checkout_url ?? '');
if (order.status !== 201 && order.status !== 200) process.exit(1);
const orderId = order.body.order_id as string;

const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(process.env.COMMERCE_DB ?? '../local/commerce.db');
const row = db.prepare('SELECT terms_hash, approval_challenge FROM orders WHERE id=?').get(orderId) as any;
const verifiedAt = Date.now();
const challengeId = row?.approval_challenge ?? `chl_${verifiedAt}`;
const assertion = JSON.stringify({ order_id: orderId, terms_hash: row.terms_hash, challenge_id: challengeId, verified_at: verifiedAt });
const ts = Math.floor(verifiedAt / 1000);
const digest = createHmac('sha256', process.env.COMMERCE_APPROVAL_SECRET ?? '').update(`${ts}.${assertion}`).digest('hex');
const approval = await call('POST', `/v1/orders/${orderId}/approval`, { challenge_id: challengeId, terms_hash: row.terms_hash, verified_at: verifiedAt }, { 'x-approval-signature': `t=${ts},v1=${digest}` });
console.log('approval', approval.status, approval.body.approved ?? approval.body.error);

const paid = await call('POST', `/v1/orders/${orderId}/pay-card`, {});
console.log('pay-card', paid.status, JSON.stringify(paid.body).slice(0, 400));
