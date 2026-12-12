/**
 * The page where a person sets their own limits.
 *
 * The link carries a signature and an expiry, so it opens without an API key —
 * the person reading it in a chat has one of those and not the other. Nothing on
 * the page is trusted: every number is re-checked against the sliders' own floors
 * and ceilings before it is stored.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { escapeHtml as escape } from './signin.ts';
import type { PersonLimitField, PersonLimits } from '../stocks/personlimits.ts';

/** A week, so a link sent in a chat still works when the person gets to it. */
export const LIMITS_TTL_SECONDS = 7 * 24 * 60 * 60;

/** The salted hash an order and a wallet already use, never the person's own text. */
const HASH = /^u_[A-Za-z0-9_-]{22}$/;

function signature(secret: string, userRefHash: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`limits.${userRefHash}.${expiresAt}`).digest('hex').slice(0, 40);
}

/** The link a person opens to move their own sliders. */
export function limitsLink(input: {
  secret: string;
  origin: string;
  userRefHash: string;
  now?: number;
  ttlSeconds?: number;
}): { url: string; expires_at: string } {
  const at = input.now ?? Date.now();
  const expiresAt = Math.floor(at / 1000) + (input.ttlSeconds ?? LIMITS_TTL_SECONDS);
  const sig = signature(input.secret, input.userRefHash, expiresAt);
  const origin = input.origin.replace(/\/$/, '');
  return {
    url: `${origin}/limits?u=${input.userRefHash}&until=${expiresAt}&sig=${sig}`,
    expires_at: new Date(expiresAt * 1000).toISOString(),
  };
}

/** Whether a link was minted here and has not run out. */
export function readLimitsLink(input: {
  secret: string;
  userRefHash: string | null;
  until: string | null;
  sig: string | null;
  now?: number;
}): { ok: true; userRefHash: string } | { ok: false; reason: string } {
  const userRefHash = String(input.userRefHash ?? '');
  if (!HASH.test(userRefHash)) return { ok: false, reason: 'This link is missing who it is for.' };
  const expiresAt = Number(input.until ?? '');
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: 'This link is malformed.' };
  if (expiresAt * 1000 <= (input.now ?? Date.now())) {
    return { ok: false, reason: 'This link has expired. Ask Bailey for a fresh one.' };
  }
  const presented = String(input.sig ?? '');
  if (!/^[0-9a-f]{40}$/.test(presented)) return { ok: false, reason: 'This link is malformed.' };
  const expected = signature(input.secret, userRefHash, expiresAt);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'This link was not made here. Ask Bailey for a fresh one.' };
  }
  return { ok: true, userRefHash };
}

const CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 48px 20px 64px;
    background: #0b1015; color: #e9eff5;
    font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main { width: min(620px, 100%); margin: 0 auto; }
  h1 { margin: 0 0 10px; font-size: clamp(26px, 4vw, 32px); line-height: 1.15; letter-spacing: -0.02em; font-weight: 600; }
  .lead { margin: 0 0 36px; color: #8c99a7; max-width: 52ch; }
  section { margin: 0 0 34px; }
  h2 { margin: 0 0 4px; font-size: 13px; font-weight: 600; letter-spacing: 0.10em; text-transform: uppercase; color: #93a3b2; }
  .field { padding: 20px 0; border-top: 1px solid rgba(233,239,245,0.08); }
  .field:first-of-type { border-top: 0; }
  .head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
  label { font-weight: 500; }
  .value { font-variant-numeric: tabular-nums; color: #79bed1; font-weight: 600; white-space: nowrap; }
  .value small { color: #8c99a7; font-weight: 500; font-size: 13px; margin-left: 4px; }
  .help { margin: 2px 0 14px; color: #8c99a7; font-size: 14px; }
  .scale { display: flex; justify-content: space-between; margin-top: 6px; color: #6f7c89; font-size: 12px; font-variant-numeric: tabular-nums; }
  input[type="range"] { width: 100%; height: 28px; margin: 0; background: transparent; appearance: none; -webkit-appearance: none; }
  input[type="range"]::-webkit-slider-runnable-track { height: 2px; background: rgba(233,239,245,0.18); border-radius: 2px; }
  input[type="range"]::-moz-range-track { height: 2px; background: rgba(233,239,245,0.18); border-radius: 2px; }
  input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none; width: 16px; height: 16px; margin-top: -7px; border-radius: 50%;
    background: #79bed1; border: 3px solid #0b1015;
  }
  input[type="range"]::-moz-range-thumb { width: 16px; height: 16px; border-radius: 50%; background: #79bed1; border: 3px solid #0b1015; }
  input[type="range"]:focus-visible { outline: 1px solid #79bed1; outline-offset: 6px; }
  button {
    width: 100%; margin-top: 8px; padding: 15px 20px; border: 0; border-radius: 12px;
    background: #79bed1; color: #07100f; font: inherit; font-weight: 600; cursor: pointer;
  }
  button:active { transform: translateY(1px); }
  .saved { margin: 0 0 28px; padding: 12px 16px; border-radius: 10px; background: rgba(121,190,209,0.12); color: #cfe6ee; font-size: 14px; }
  .problem { margin: 0 0 28px; padding: 12px 16px; border-radius: 10px; background: rgba(226,145,130,0.12); color: #f0c9c2; font-size: 14px; }
  footer { margin-top: 32px; color: #6f7c89; font-size: 13px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
`;

function fieldHtml(field: PersonLimitField, value: string): string {
  const id = `f_${field.key}`;
  return `<div class="field">
  <div class="head">
    <label for="${id}">${escape(field.label)}</label>
    <span class="value"><span data-value="${id}">${escape(value)}</span><small>${escape(field.unit)}</small></span>
  </div>
  <p class="help">${escape(field.help)}</p>
  <input id="${id}" type="range" name="${escape(field.key)}" min="${escape(field.floor)}" max="${escape(field.ceiling)}" step="${escape(field.step)}" value="${escape(value)}">
  <div class="scale"><span>${escape(field.floor)} ${escape(field.unit)}</span><span>${escape(field.ceiling)} ${escape(field.unit)}</span></div>
</div>`;
}

export function limitsPage(input: {
  userRefHash: string;
  until: string;
  sig: string;
  limits: PersonLimits;
  fields: PersonLimitField[];
  saved?: boolean;
  problem?: string;
}): string {
  const buy = input.fields.filter((field) => field.key.startsWith('buy_'));
  const send = input.fields.filter((field) => field.key.startsWith('send_'));
  const action = `/limits?u=${encodeURIComponent(input.userRefHash)}&until=${encodeURIComponent(input.until)}&sig=${encodeURIComponent(input.sig)}`;
  const expires = new Date(Number(input.until) * 1000);
  const when = Number.isNaN(expires.getTime())
    ? ''
    : expires.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const state = input.saved
    ? '<p class="saved">Saved. These are the numbers Bailey checks from now on.</p>'
    : input.problem
      ? `<p class="problem">${escape(input.problem)}</p>`
      : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Your limits</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>Your limits</h1>
<p class="lead">These are yours to set. Bailey checks them before every buy and every transfer, and anything above them is refused with the number it hit. Move a slider and save — the change applies straight away.</p>
${state}
<form method="post" action="${escape(action)}">
<section>
<h2>Buying stock</h2>
${buy.map((field) => fieldHtml(field, input.limits[field.key])).join('\n')}
</section>
<section>
<h2>Moving money out</h2>
${send.map((field) => fieldHtml(field, input.limits[field.key])).join('\n')}
</section>
<button type="submit">Save limits</button>
</form>
<footer>
${input.limits.updated_at ? `Last saved ${escape(new Date(input.limits.updated_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }))}. ` : 'Still the starting numbers. '}${when ? `This link works until ${escape(when)}.` : ''}
</footer>
</main>
<script>
for (const field of document.querySelectorAll('input[type="range"]')) {
  const out = document.querySelector('[data-value="' + field.id + '"]');
  if (out) field.addEventListener('input', () => { out.textContent = field.value; });
}
</script>
</body>
</html>`;
}

/** What a person sees when their link no longer opens the page. */
export function limitsClosed(reason: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Your limits</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>Your limits</h1>
<p class="problem">${escape(reason)}</p>
<p class="lead">Nothing was changed. Ask Bailey to send the link again.</p>
</main>
</body>
</html>`;
}
