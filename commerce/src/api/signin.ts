/**
 * One-time sign-in relay.
 *
 * A page needs a password the assistant must never see, type or log. The person
 * opens the link, types it once, and the box's browser claims it straight from
 * memory: nothing is written to disk, nothing reaches the model, and the token
 * dies after a few minutes or on the first claim.
 */
export type SigninKind = 'password' | 'code';

export type SigninEntry = {
  token: string;
  origin: string;
  label: string;
  kind: SigninKind;
  createdAt: number;
  expiresAt: number;
  secret: string | null;
};

const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 50;

export class SigninRelay {
  private entries = new Map<string, SigninEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private prune(at: number) {
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= at) this.entries.delete(token);
    }
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest.token);
    }
  }

  create(input: { origin: string; label: string; kind?: SigninKind; token: string; at: number }): SigninEntry {
    this.prune(input.at);
    const entry: SigninEntry = {
      token: input.token,
      origin: input.origin,
      label: input.label,
      kind: input.kind === 'code' ? 'code' : 'password',
      createdAt: input.at,
      expiresAt: input.at + this.ttlMs,
      secret: null,
    };
    this.entries.set(entry.token, entry);
    return entry;
  }

  open(token: string, at: number): SigninEntry | null {
    this.prune(at);
    const entry = this.entries.get(token);
    return entry && entry.expiresAt > at ? entry : null;
  }

  submit(token: string, secret: string, at: number): SigninEntry | null {
    const entry = this.open(token, at);
    if (!entry || entry.secret !== null) return null;
    entry.secret = secret;
    return entry;
  }

  claim(token: string, at: number): SigninEntry | null {
    const entry = this.open(token, at);
    if (!entry || entry.secret === null) return null;
    this.entries.delete(token);
    return entry;
  }
}

/** The stores whose sign-in link signs the person in with the details they type. */
export type StoreSigninMerchant = 'konga' | 'jumia';

/**
 * A store sign-in link: the person types their store email or phone and password
 * on our page, and the browser signs in and keeps the session. The password is
 * never stored and never reaches the chat.
 */
export type StoreSigninEntry = {
  merchant: StoreSigninMerchant;
  token: string;
  userRefHash: string;
  city: string;
  device: 'desktop' | 'mobile';
  createdAt: number;
  expiresAt: number;
  resumeUrl: string | null;
};

const STORE_SIGNIN_TTL_MS = 10 * 60 * 1000;

export class StoreSigninRelay {
  private entries = new Map<string, StoreSigninEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = STORE_SIGNIN_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private prune(at: number) {
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= at) this.entries.delete(token);
    }
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest.token);
    }
  }

  /** A live link for this person and store, so a repeated error does not mint another bearer. */
  findLive(merchant: StoreSigninMerchant, userRefHash: string, at: number): StoreSigninEntry | null {
    this.prune(at);
    for (const entry of this.entries.values()) {
      if (entry.merchant === merchant && entry.userRefHash === userRefHash && entry.expiresAt > at) return entry;
    }
    return null;
  }

  create(input: { merchant: StoreSigninMerchant; token: string; userRefHash: string; city: string; device: 'desktop' | 'mobile'; at: number }): StoreSigninEntry {
    this.prune(input.at);
    const entry: StoreSigninEntry = {
      merchant: input.merchant,
      token: input.token,
      userRefHash: input.userRefHash,
      city: input.city,
      device: input.device,
      createdAt: input.at,
      expiresAt: input.at + this.ttlMs,
      resumeUrl: null,
    };
    this.entries.set(entry.token, entry);
    return entry;
  }

  open(token: string, at: number): StoreSigninEntry | null {
    this.prune(at);
    const entry = this.entries.get(token);
    return entry && entry.expiresAt > at ? entry : null;
  }

  remember(token: string, resumeUrl: string | null): void {
    const entry = this.entries.get(token);
    if (entry) entry.resumeUrl = resumeUrl;
  }

  finish(token: string): void {
    this.entries.delete(token);
  }
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

const SIGNIN_CSS = `
  :root { color-scheme: light dark; }
  body { margin:0; font:16px/1.5 -apple-system, system-ui, sans-serif; display:grid; place-items:center; min-height:100vh; background:#f6f6f8; color:#111118; }
  main { width:min(420px, 92vw); background:#fff; padding:28px; border-radius:18px; box-shadow:0 8px 30px rgba(0,0,0,.08); }
  h1 { font-size:20px; margin:0 0 12px; }
  p { margin:8px 0; }
  .muted { color:#6b6b76; font-size:14px; }
  .small { font-size:12px; margin-top:18px; }
  .problem { color:#a11414; font-weight:600; }
  label { display:block; font-size:14px; color:#6b6b76; margin-top:16px; }
  input { width:100%; margin-top:6px; padding:14px; font-size:16px; border:1px solid #d4d4dd; border-radius:12px; box-sizing:border-box; }
  button { width:100%; margin-top:16px; padding:14px; font-size:16px; font-weight:600; border:0; border-radius:12px; background:#111118; color:#fff; }
`;

export function signinPage(input: {
  token: string;
  origin: string;
  label: string;
  kind?: SigninKind;
  problem?: string;
  done?: boolean;
}): string {
  const kind = input.kind === 'code' ? 'code' : 'password';
  if (input.done) {
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Password sent</title><style>${SIGNIN_CSS}</style>
<main><h1>Password sent</h1>
<p>Bailey has it now and is finishing the sign-in at ${escapeHtml(input.label || input.origin)}.</p>
<p class="muted">Go back to the chat and say done. This link is spent.</p></main>`;
  }
  const heading = kind === 'code' ? 'Enter the code' : 'Enter your password';
  const hint = kind === 'code'
    ? 'The code you were just sent. It goes straight to the browser session — not to the chat, not to any log.'
    : 'It goes straight to the browser session — not to the chat, not to any log.';
  const field = kind === 'code'
    ? `<label for="password">One-time code</label>
<input id="password" name="password" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="12" autofocus>`
    : `<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="200" autofocus>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${kind === 'code' ? 'One-time code' : 'Sign in'}</title><style>${SIGNIN_CSS}</style>
<main>
<h1>${heading}</h1>
<p class="muted">For ${escapeHtml(input.label || input.origin)}. ${hint}</p>
${input.problem ? `<p class="problem">${escapeHtml(input.problem)}</p>` : ''}
<form method="post" action="/signin/${escapeHtml(input.token)}">
${field}
<button type="submit">Send to Bailey</button>
</form>
<p class="muted small">Expires in five minutes and can be used once.</p>
</main>`;
}
