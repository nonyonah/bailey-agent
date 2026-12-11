/**
 * The developer console: one page a developer can open to see their own keys'
 * activity, set their webhook URL, and check what the funnel looks like.
 *
 * It holds no session records and stores no key. A person signs in with the API
 * key they already have, and the server answers with a short-lived signed cookie
 * naming the developer; the key itself is never written anywhere. Every value on
 * the page is escaped on the way in, because a merchant title is untrusted text.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Developer, Store } from '../core/store.ts';
import { formatMoney, type Money } from '../core/money.ts';

export const CONSOLE_COOKIE = 'commerce_console';
/** How long a console sign-in lasts. Short, because it is only a look-around. */
export const CONSOLE_TTL_SECONDS = 8 * 60 * 60;

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function signature(secret: string, developerId: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`console.${developerId}.${expiresAt}`).digest('hex');
}

/** A cookie value that names one developer until it expires. */
export function consoleCookie(secret: string, developerId: string, now = Date.now()): string {
  const expiresAt = Math.floor(now / 1000) + CONSOLE_TTL_SECONDS;
  return `${developerId}.${expiresAt}.${signature(secret, developerId, expiresAt)}`;
}

/** The developer a cookie names, or null when it is forged, stale or malformed. */
export function readConsoleCookie(secret: string, raw: string | undefined, now = Date.now()): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [developerId, expiresText, presented] = parts as [string, string, string];
  if (!/^dev_[0-9a-f]{24}$/.test(developerId)) return null;
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(now / 1000)) return null;
  const expected = signature(secret, developerId, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return developerId;
}

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --line: #d8d8d8; --muted: #666; }
  @media (prefers-color-scheme: dark) { :root { --line: #3a3a3a; --muted: #9a9a9a; } }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 60rem; padding: 1.5rem; }
  h1 { font-size: 1.2rem; margin: 0 0 .25rem; }
  h2 { font-size: .95rem; margin: 1.75rem 0 .5rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .35rem .5rem; border-bottom: 1px solid var(--line); font-variant-numeric: tabular-nums; }
  th { font-weight: 600; color: var(--muted); font-size: .8rem; text-transform: uppercase; }
  .row { display: flex; gap: 1rem; align-items: baseline; flex-wrap: wrap; }
  .muted { color: var(--muted); }
  .badge { border: 1px solid var(--line); border-radius: 999px; padding: 0 .5rem; font-size: .75rem; }
  form { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-top: .5rem; }
  input[type=url], input[type=password] { font: inherit; padding: .35rem .5rem; min-width: 22rem; }
  button { font: inherit; padding: .35rem .8rem; }
  .notice { border-left: 3px solid currentColor; padding: .4rem .75rem; margin: 1rem 0; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

export function loginPage(notice?: string): string {
  return shell('Commerce console', `
<h1>Commerce console</h1>
<p class="muted">Sign in with the API key you were given at registration. It is checked and then forgotten: the browser keeps a short-lived signed cookie, never the key.</p>
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ''}
<form method="post" action="/console/login">
  <input type="password" name="api_key" autocomplete="off" required placeholder="sk_..." aria-label="API key">
  <button type="submit">Sign in</button>
</form>
`);
}

export interface ConsoleData {
  readonly developer: Developer;
  readonly spend: Array<{ window: string; used: Money }>;
  readonly funnel: Array<{ stage: string; count: number }>;
  readonly ordersByStatus: Array<{ status: string; count: number }>;
  readonly orders: Array<{ id: string; status: string; merchant: string; title: string; total: Money; at: number }>;
  readonly events: Array<{ type: string; source: string; merchant: string; orderId: string | null; amount: Money | null; at: number }>;
  readonly notice?: string;
}

function money(value: Money | null): string {
  return value === null ? '—' : `${formatMoney(value)} ${value.currency}`;
}

function when(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, 16);
}

export function consolePage(data: ConsoleData): string {
  const { developer } = data;
  const spendRows = data.spend
    .map((entry) => `<tr><td>${escapeHtml(entry.window)}</td><td>${escapeHtml(money(entry.used))}</td></tr>`)
    .join('');
  const funnelRows = data.funnel
    .map((entry) => `<tr><td>${escapeHtml(entry.stage)}</td><td>${escapeHtml(entry.count)}</td></tr>`)
    .join('');
  const statusRows = data.ordersByStatus
    .map((entry) => `<tr><td>${escapeHtml(entry.status)}</td><td>${escapeHtml(entry.count)}</td></tr>`)
    .join('');
  const orderRows = data.orders
    .map((order) => `<tr>
      <td><code>${escapeHtml(order.id)}</code></td>
      <td>${escapeHtml(order.status)}</td>
      <td>${escapeHtml(order.merchant)}</td>
      <td>${escapeHtml(order.title)}</td>
      <td>${escapeHtml(money(order.total))}</td>
      <td class="muted">${escapeHtml(when(order.at))}</td>
    </tr>`)
    .join('');
  const eventRows = data.events
    .map((event) => `<tr>
      <td>${escapeHtml(event.type)}</td>
      <td>${escapeHtml(event.source)}</td>
      <td>${escapeHtml(event.merchant)}</td>
      <td>${event.orderId ? `<code>${escapeHtml(event.orderId)}</code>` : '—'}</td>
      <td>${escapeHtml(money(event.amount))}</td>
      <td class="muted">${escapeHtml(when(event.at))}</td>
    </tr>`)
    .join('');

  return shell('Commerce console', `
<div class="row">
  <h1>${escapeHtml(developer.name)}</h1>
  <span class="badge">${developer.testMode ? 'test mode' : 'live keys'}</span>
  <span class="muted">${escapeHtml(developer.id)}</span>
  <form method="post" action="/console/test-mode" style="margin:0">
    <input type="hidden" name="test_mode" value="${developer.testMode ? '' : 'on'}">
    <button type="submit">${developer.testMode ? 'Turn test mode off' : 'Turn test mode on'}</button>
  </form>
  <form method="post" action="/console/logout" style="margin:0"><button type="submit">Sign out</button></form>
</div>
${data.notice ? `<p class="notice">${escapeHtml(data.notice)}</p>` : ''}
${developer.testMode ? '' : `<p class="notice">This developer is not in test mode. Nothing here moves money by itself, but a rail will refuse a live key rather than spend it.</p>`}

<h2>Spend against caps</h2>
<table><thead><tr><th>Window</th><th>Held and settled</th></tr></thead><tbody>
${spendRows || '<tr><td colspan="2" class="muted">Nothing spent yet</td></tr>'}
</tbody></table>

<h2>Webhook</h2>
<p class="muted">Where <code>order.updated</code> is posted. It must be https; an empty value turns delivery off. A per-developer signing secret is configured by the operator, never here.</p>
<form method="post" action="/console/webhook">
  <input type="url" name="webhook_url" value="${escapeHtml(developer.webhookUrl ?? '')}" placeholder="https://example.com/commerce/webhook" aria-label="Webhook URL">
  <button type="submit">Save</button>
</form>

<h2>Funnel</h2>
<table><thead><tr><th>Stage</th><th>Count</th></tr></thead><tbody>
${funnelRows || '<tr><td colspan="2" class="muted">No events yet</td></tr>'}
</tbody></table>

<h2>Orders by status</h2>
<table><thead><tr><th>Status</th><th>Count</th></tr></thead><tbody>
${statusRows || '<tr><td colspan="2" class="muted">No orders yet</td></tr>'}
</tbody></table>

<h2>Recent orders</h2>
<table><thead><tr><th>Id</th><th>Status</th><th>Merchant</th><th>Title</th><th>Total</th><th>Updated</th></tr></thead><tbody>
${orderRows || '<tr><td colspan="6" class="muted">No orders yet</td></tr>'}
</tbody></table>

<h2>Event log</h2>
<p class="muted">One line per step, with a salted consumer hash in place of the person. Names, phone numbers, emails and card data are never in this table.</p>
<table><thead><tr><th>Type</th><th>Source</th><th>Merchant</th><th>Order</th><th>Amount</th><th>At</th></tr></thead><tbody>
${eventRows || '<tr><td colspan="6" class="muted">No events yet</td></tr>'}
</tbody></table>
`);
}

/** Everything the page shows, read through the store the privacy rules already guard. */
export async function consoleData(store: Store, developer: Developer, now = Date.now()): Promise<ConsoleData> {
  const currency = 'NGN' as const;
  const spend = (await store.spend(developer.id, currency, now))
    .map((entry) => ({ window: entry.window, used: { currency, units: entry.units } as Money }));
  const orders = (await store.orders(developer.id, undefined, 20)).map((order) => ({
    id: order.id,
    status: order.status,
    merchant: order.merchant,
    title: order.title,
    total: order.total,
    at: order.updatedAt,
  }));
  return {
    developer,
    spend,
    funnel: await store.funnel(developer.id),
    ordersByStatus: await store.ordersByStatus(developer.id),
    orders,
    events: (await store.events(developer.id, 20)).map((event) => ({
      type: event.type,
      source: event.source,
      merchant: event.merchant,
      orderId: event.order_id,
      amount: event.amount,
      at: Date.parse(event.timestamp),
    })),
  };
}

/** Signed, long-lived link the person taps to approve one order at its exact total. */
export function approvalSignature(secret: string, orderId: string, termsHash: string): string {
  return createHmac('sha256', secret).update(`${orderId}.${termsHash}`).digest('hex').slice(0, 40);
}

export function approvalPage(input: {
  orderId: string;
  termsHash: string;
  signature: string;
  title: string;
  merchant: string;
  total: string;
  done?: boolean;
  problem?: string;
}): string {
  if (input.done) {
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approved</title><style>${REVIEW_CSS}</style>
<main><h1>Approved</h1><p class="big">${input.total} at ${input.merchant}</p>
<p>Go back to the chat and tell Bailey it is approved.</p></main>`;
  }
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve purchase</title><style>${REVIEW_CSS}</style>
<main>
<h1>Approve this purchase</h1>
${input.problem ? `<p class="problem">${input.problem}</p>` : ''}
<p class="big">${input.total}</p>
<p>${input.title}</p>
<p class="muted">${input.merchant} · sandbox credentials, no real money moves</p>
<form method="post" action="/approve">
<input type="hidden" name="order" value="${input.orderId}">
<input type="hidden" name="terms" value="${input.termsHash}">
<input type="hidden" name="sig" value="${input.signature}">
<button type="submit">Approve ${input.total}</button>
</form>
<p class="muted small">A production deployment approves with a passkey on the review site; this page exists so a sandbox order can be approved without one.</p>
</main>`;
}

const REVIEW_CSS = `
  :root { color-scheme: light dark; }
  body { margin:0; font:16px/1.5 -apple-system, system-ui, sans-serif; display:grid; place-items:center; min-height:100vh; background:#f6f6f8; color:#111118; }
  main { width:min(420px, 92vw); background:#fff; padding:28px; border-radius:18px; box-shadow:0 8px 30px rgba(0,0,0,.08); }
  h1 { font-size:20px; margin:0 0 12px; }
  .big { font-size:32px; font-weight:700; margin:8px 0; }
  .muted { color:#6b6b76; font-size:14px; }
  .small { font-size:12px; margin-top:18px; }
  .problem { color:#a11414; font-weight:600; }
  button { width:100%; margin-top:16px; padding:14px; font-size:16px; font-weight:600; border:0; border-radius:12px; background:#111118; color:#fff; }
`;
