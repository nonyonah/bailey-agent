/**
 * The page the person taps to sign a swap in their own wallet.
 *
 * The transaction is built here and signed there: this page holds no key, and if
 * nobody opens it the swap simply expires.
 */
export function swapPage(input: {
  summary: string;
  wallet: string;
  expired: boolean;
  transaction: string;
  token?: string;
  agent?: boolean;
}): string {
  const body = input.expired
    ? `<h1>This swap expired</h1><p class="muted">Quotes only live ten minutes. Ask Bailey for a fresh one.</p>`
    : `<h1>Approve this swap</h1>
<p class="big">${escape(input.summary)}</p>
<p class="muted">Wallet ${escape(input.wallet.slice(0, 4))}…${escape(input.wallet.slice(-4))} · nothing moves until you approve</p>
<button id="go">${input.agent ? 'Approve and swap' : 'Approve in wallet'}</button>
<p id="status" class="muted small">Waiting</p>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve swap</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; font:16px/1.5 -apple-system, system-ui, sans-serif; display:grid; place-items:center; min-height:100vh; background:#f6f6f8; color:#111118; }
  main { width:min(420px, 92vw); background:#fff; padding:28px; border-radius:18px; box-shadow:0 8px 30px rgba(0,0,0,.08); }
  h1 { font-size:20px; margin:0 0 12px; }
  .big { font-size:26px; font-weight:700; margin:8px 0; }
  .muted { color:#6b6b76; font-size:14px; }
  .small { font-size:12px; margin-top:18px; word-break:break-all; }
  button { width:100%; margin-top:16px; padding:14px; font-size:16px; font-weight:600; border:0; border-radius:12px; background:#111118; color:#fff; }
  button[disabled] { opacity:.5; }
</style>
<main>${body}</main>
${input.agent ? `<script>
const TOKEN = ${JSON.stringify(input.token ?? '')};
const status = document.getElementById('status');
const go = document.getElementById('go');
if (go) go.addEventListener('click', async () => {
  go.disabled = true;
  status.textContent = 'Signing…';
  try {
    const response = await fetch('/v1/swap/execute', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: TOKEN }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || data.error || 'the swap was refused');
    status.textContent = 'Swapped. Signature ' + data.signature;
  } catch (error) {
    go.disabled = false;
    status.textContent = String(error?.message || error);
  }
});
</script>` : `<script type="module">
import { Transaction, Connection } from 'https://esm.sh/@solana/web3.js@1.95.3';
const TX = ${JSON.stringify(input.transaction)};
const status = document.getElementById('status');
const go = document.getElementById('go');
if (go) go.addEventListener('click', async () => {
  go.disabled = true;
  try {
    const provider = window.phantom?.solana ?? window.solana;
    if (!provider) throw new Error('No Solana wallet in this browser. Open this link where Phantom is installed.');
    status.textContent = 'Connecting to your wallet…';
    await provider.connect();
    const transaction = Transaction.from(Uint8Array.from(atob(TX), (c) => c.charCodeAt(0)));
    status.textContent = 'Waiting for your signature…';
    const signed = await provider.signTransaction(transaction);
    status.textContent = 'Sending…';
    const connection = new Connection('https://api.mainnet-beta.solana.com', 'confirmed');
    const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
    status.textContent = 'Sent ' + signature + ' — tell Bailey and it will confirm the swap.';
  } catch (error) {
    go.disabled = false;
    status.textContent = String(error?.message || error);
  }
});
</script>`}`;
}

function escape(value: string): string {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] ?? char));
}
