/**
 * Browser runs, one fresh context per run, behind a provider interface.
 *
 * Every navigation is allowlist-checked, every saved session is encrypted with
 * AES-256-GCM under a key that is not in the database, and every step lands in
 * an audit log. Screenshots mask credential fields by default.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../core/store.ts';
import { isAllowlisted, type Coordinates, type LinkedSession } from '../core/merchant.ts';
import { launchStealth, STEALTH_INIT } from './stealth.ts';
import { CommerceError } from '../core/errors.ts';

export type Device = 'desktop' | 'mobile';

export interface RunContext {
  readonly userId: string;
  readonly city: string;
  readonly device: Device;
  readonly coordinates?: Coordinates;
  /** Merchant domains this run may reach. Anything else is aborted. */
  readonly allowlist: readonly string[];
  /** Domain whose saved session is loaded and refreshed, when the caller holds one. */
  readonly saveSession?: boolean;
}

const DEVICE = {
  desktop: { viewport: { width: 1366, height: 900 }, userAgent: undefined },
  mobile: { viewport: { width: 390, height: 844 }, userAgent: undefined },
} as const;

/** Fields whose value must never reach a screenshot or a log line. */
export const SECRET_FIELDS = [
  'input[type="password"]',
  'input[autocomplete*="cc-"]',
  'input[name*="card" i]',
  'input[name*="cvv" i]',
  'input[name*="cvc" i]',
  'input[name*="pin" i]',
  'input[name*="otp" i]',
];

/** A saved session: enough to resume a login, never a password. */
export interface SavedState {
  readonly state: unknown;
  readonly savedAt: number;
  readonly expiresAt: number;
  readonly city: string;
  readonly device: Device;
  /**
   * True only when the person linked this session or signed in to produce it.
   * A session saved by a guest cart run is not a login and must never be treated
   * as one.
   */
  readonly signedIn?: boolean;
}

/**
 * A Playwright storage state, as a person's own browser produced it. Bounded and
 * shape-checked before it is encrypted, so an upload cannot smuggle in anything
 * the browser run would not understand.
 */
export function validateStorageState(state: unknown): { cookies: unknown[]; origins?: unknown[] } {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new CommerceError('invalid_input', 'storage_state must be a Playwright storage state object');
  }
  const record = state as Record<string, unknown>;
  if (!Array.isArray(record.cookies)) {
    throw new CommerceError('invalid_input', 'storage_state must carry a cookies array');
  }
  if (record.origins !== undefined && !Array.isArray(record.origins)) {
    throw new CommerceError('invalid_input', 'storage_state origins must be an array when present');
  }
  if (record.origins !== undefined && record.origins.length > 500) {
    throw new CommerceError('invalid_input', 'storage_state carries too many origins');
  }
  if (record.cookies.length > 500) throw new CommerceError('invalid_input', 'storage_state carries too many cookies');
  return { cookies: record.cookies, ...(record.origins !== undefined ? { origins: record.origins } : {}) };
}

/**
 * Where a person's established session lives between runs. Two implementations:
 * the filesystem for a single box, and the database so any instance can serve
 * any person.
 */
export interface SessionVault {
  save(userId: string, saved: Omit<SavedState, 'savedAt'>, now?: number): Promise<void>;
  load(userId: string, now?: number): Promise<SavedState | null>;
  delete(userId: string): Promise<boolean>;
  purgeExpired(now?: number): Promise<number>;
}

export class SessionStore implements SessionVault {
  readonly #dir: string;
  readonly #key: Buffer;

  constructor(directory: string, key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('session key must be 32 bytes');
    this.#dir = directory;
    this.#key = key;
  }

  #file(userId: string): string {
    const safe = Buffer.from(userId).toString('base64url');
    return path.join(this.#dir, `${safe}.enc`);
  }

  async save(userId: string, saved: Omit<SavedState, 'savedAt'>, now = Date.now()): Promise<void> {
    if (saved.expiresAt <= now) throw new Error('a session that has already expired is not saved');
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const plaintext = Buffer.from(JSON.stringify({ ...saved, savedAt: now }), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope = JSON.stringify({
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ciphertext.toString('base64'),
    });
    const file = this.#file(userId);
    await writeFile(file, envelope, { mode: 0o600 });
    await chmod(file, 0o600);
  }

  async load(userId: string, now = Date.now()): Promise<SavedState | null> {
    let envelope: string;
    try {
      envelope = await readFile(this.#file(userId), 'utf8');
    } catch {
      return null;
    }
    let parsed: { iv: string; tag: string; data: string };
    try {
      parsed = JSON.parse(envelope) as { iv: string; tag: string; data: string };
    } catch {
      throw new CommerceError('internal', 'saved session is unreadable');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(parsed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    let saved: SavedState;
    try {
      saved = JSON.parse(Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]).toString('utf8')) as SavedState;
    } catch {
      throw new CommerceError('internal', 'saved session failed its integrity check');
    }
    if (saved.expiresAt <= now) {
      await this.delete(userId);
      return null;
    }
    return saved;
  }

  async delete(userId: string): Promise<boolean> {
    try {
      await unlink(this.#file(userId));
      return true;
    } catch {
      return false;
    }
  }

  async purgeExpired(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const name of await readdir(this.#dir).catch(() => [] as string[])) {
      if (!name.endsWith('.enc')) continue;
      const userId = Buffer.from(name.slice(0, -4), 'base64url').toString('utf8');
      if ((await this.load(userId, now)) === null) removed += 1;
    }
    return removed;
  }
}

/** The same vault, in the database, encrypted with the same key. */
export class SqlSessionStore implements SessionVault {
  readonly #store: Store;
  readonly #key: Buffer;

  constructor(options: { store: Store; key: Buffer }) {
    if (!Buffer.isBuffer(options.key) || options.key.length !== 32) throw new Error('session key must be 32 bytes');
    this.#store = options.store;
    this.#key = options.key;
  }

  async save(userId: string, saved: Omit<SavedState, 'savedAt'>, now = Date.now()): Promise<void> {
    if (saved.expiresAt <= now) throw new Error('a session that has already expired is not saved');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const plaintext = Buffer.from(JSON.stringify({ ...saved, savedAt: now }), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    await this.#store.saveBrowserSession({
      userId,
      city: saved.city,
      device: saved.device,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ciphertext.toString('base64'),
      savedAt: now,
      expiresAt: saved.expiresAt,
    });
  }

  async load(userId: string, now = Date.now()): Promise<SavedState | null> {
    const row = await this.#store.browserSession(userId);
    if (!row) return null;
    const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(row.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
    let saved: SavedState;
    try {
      saved = JSON.parse(Buffer.concat([decipher.update(Buffer.from(row.data, 'base64')), decipher.final()]).toString('utf8')) as SavedState;
    } catch {
      throw new CommerceError('internal', 'saved session failed its integrity check');
    }
    if (saved.expiresAt <= now) {
      await this.delete(userId);
      return null;
    }
    return saved;
  }

  async delete(userId: string): Promise<boolean> {
    return this.#store.deleteBrowserSession(userId);
  }

  async purgeExpired(now = Date.now()): Promise<number> {
    return this.#store.purgeBrowserSessions(now);
  }
}

export class Run {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly contextInfo: RunContext;
  /** True when a saved session for this person was loaded into the run. */
  readonly resumed: boolean;
  /** True when the run's session is a signed-in one: linked by the person or saved after a sign-in. */
  #signedIn: boolean;
  readonly #store: SessionVault | null;
  readonly #auditFile: string;
  readonly #allowLocalhttp: boolean;
  #heavyBlocked = false;

  constructor(page: Page, context: BrowserContext, info: RunContext, store: SessionVault | null, auditFile: string, allowLocalhttp = false, resumed = false, signedIn = false) {
    this.#allowLocalhttp = allowLocalhttp;
    this.page = page;
    this.context = context;
    this.contextInfo = info;
    this.#store = store;
    this.#auditFile = auditFile;
    this.resumed = resumed;
    this.#signedIn = signedIn;
  }

  get signedIn(): boolean {
    return this.#signedIn;
  }

  async audit(action: string, detail: Record<string, unknown> = {}): Promise<void> {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      user: Buffer.from(this.contextInfo.userId).toString('base64url').slice(0, 12),
      action,
      url: this.page.url(),
      ...detail,
    });
    await appendFile(this.#auditFile, `${line}\n`, { mode: 0o600 });
  }

  /** Load a URL only when its host is allowlisted, before the request leaves the browser. */
  async open(url: string): Promise<void> {
    const fixture = this.#allowLocalhttp && /^http:\/\/127\.0\.0\.1(:|\/)/.test(url);
    if (!fixture && !isAllowlisted(url, this.contextInfo.allowlist)) {
      await this.audit('navigation_refused', { target: url });
      throw new CommerceError('merchant_blocked', `refusing to open ${new URL(url).hostname}, which is not allowlisted`);
    }
    await this.audit('open', { target: url });
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  }

  /** Cart and payment steps do not need images, fonts or trackers. */
  blockHeavyAssets(blocked: boolean): void {
    this.#heavyBlocked = blocked;
  }

  async screenshot(name: string, directory: string, mask: readonly string[] = SECRET_FIELDS): Promise<string> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `${name}.png`);
    await this.page.screenshot({ path: file, mask: mask.map((selector) => this.page.locator(selector)), fullPage: false });
    await this.audit('screenshot', { name, masked: mask.length });
    return file;
  }

  /**
   * Persist the login for this user, encrypted and with a hard expiry. A run that
   * resumed a signed-in session keeps that mark; a guest run saves as a guest.
   */
  async saveSession(ttlSeconds: number, options: { signedIn?: boolean } = {}): Promise<boolean> {
    if (options.signedIn !== undefined) this.#signedIn = options.signedIn;
    if (!this.#store || !this.contextInfo.saveSession) return false;
    // A guest run must never overwrite a login the person already saved: the
    // guest cart is not theirs and would cost them the signed-in session.
    if (!this.#signedIn) {
      const existing = await this.#store.load(this.contextInfo.userId).catch(() => null);
      if (existing?.signedIn === true) {
        await this.audit('session_save_skipped', { reason: 'a signed-in session is already saved' });
        return false;
      }
    }
    const state = await this.context.storageState();
    await this.#store.save(this.contextInfo.userId, {
      state,
      expiresAt: Date.now() + ttlSeconds * 1000,
      city: this.contextInfo.city,
      device: this.contextInfo.device,
      signedIn: this.#signedIn,
    });
    await this.audit('session_saved', { ttl_seconds: ttlSeconds, signed_in: this.#signedIn });
    return true;
  }

  get heavyBlocked(): boolean {
    return this.#heavyBlocked;
  }
}

export interface BrowserProvider {
  run<T>(context: RunContext, work: (run: Run) => Promise<T>): Promise<T>;
  /** Keep a session the person established in their own browser. */
  link?(context: RunContext, state: unknown, ttlSeconds: number): Promise<LinkedSession>;
  unlink?(context: RunContext): Promise<boolean>;
}

export interface PlaywrightProviderOptions {
  readonly auditDir: string;
  readonly store?: SessionVault;
  /**
   * A browser that lives somewhere else. The provider connects to it and closes
   * the connection when the run ends, which is what keeps a hosted session from
   * outliving the work it was opened for.
   */
  readonly remote?: () => Promise<Browser>;
  readonly headless?: boolean;
  /** Tests only: permit plain http to 127.0.0.1 so a local fixture store can serve. */
  readonly allowLocalhttp?: boolean;
  /** Tests only: reuse one browser across runs, which the caller closes itself. */
  readonly launch?: () => Promise<Browser>;
  /**
   * Launch the real Chrome with the automation flags removed, for shops that
   * refuse an obviously automated browser. Slower and less predictable than the
   * bundled build, so it is opt-in rather than the default.
   */
  readonly stealth?: boolean;
}

export class PlaywrightProvider implements BrowserProvider {
  readonly #options: PlaywrightProviderOptions;

  constructor(options: PlaywrightProviderOptions) {
    this.#options = options;
  }

  async link(context: RunContext, state: unknown, ttlSeconds: number): Promise<LinkedSession> {
    const store = this.#options.store;
    if (!store) throw new CommerceError('merchant_unsupported', 'this host keeps no session store, so a login cannot be linked');
    const clean = validateStorageState(state);
    const savedAt = Date.now();
    const seconds = Number.isFinite(ttlSeconds) ? Math.floor(ttlSeconds) : 1_800;
    const expiresAt = savedAt + Math.min(Math.max(seconds, 60), 7 * 24 * 60 * 60) * 1000;
    await store.save(context.userId, { state: clean, expiresAt, city: context.city, device: context.device, signedIn: true }, savedAt);
    await mkdir(this.#options.auditDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.#options.auditDir, `${new Date(savedAt).toISOString().slice(0, 10)}.jsonl`);
    await appendFile(
      file,
      `${JSON.stringify({
        at: new Date(savedAt).toISOString(),
        user: Buffer.from(context.userId).toString('base64url').slice(0, 12),
        action: 'session_linked',
        cookies: clean.cookies.length,
        expires_at: new Date(expiresAt).toISOString(),
      })}\n`,
      { mode: 0o600 },
    );
    return { savedAt, expiresAt };
  }

  async unlink(context: RunContext): Promise<boolean> {
    return this.#options.store ? this.#options.store.delete(context.userId) : false;
  }

  async run<T>(context: RunContext, work: (run: Run) => Promise<T>): Promise<T> {
    const shared = this.#options.launch;
    const remote = this.#options.remote;
    const browser = shared
      ? await shared()
      : remote
        ? await remote()
        : this.#options.stealth
          ? await launchStealth({ headless: this.#options.headless ?? true })
          : await chromium.launch({ headless: this.#options.headless ?? true });
    let browserContext: BrowserContext | undefined;
    try {
      const saved = this.#options.store && context.saveSession ? await this.#options.store.load(context.userId) : null;
      // A login belongs to the person's account, not to a viewport or a city: a
      // signed-in session is resumed wherever they are. A guest cart is per city
      // and device, so a guest session that does not match is dropped.
      const usable =
        saved && (saved.signedIn === true || (saved.city === context.city && saved.device === context.device)) ? saved : null;
      if (saved && usable === null) {
        await this.#options.store?.delete(context.userId);
      }
      browserContext = await browser.newContext({
        ...DEVICE[context.device],
        locale: 'en-NG',
        timezoneId: 'Africa/Lagos',
        ...(context.coordinates
          ? { geolocation: { latitude: context.coordinates.latitude, longitude: context.coordinates.longitude }, permissions: ['geolocation'] }
          : {}),
        ...(usable ? { storageState: usable.state as never } : {}),
      });
      if (this.#options.stealth) await browserContext.addInitScript(STEALTH_INIT);
      const page = await browserContext.newPage();
      await mkdir(this.#options.auditDir, { recursive: true, mode: 0o700 });
      const auditFile = path.join(this.#options.auditDir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
      const run = new Run(page, browserContext, context, this.#options.store ?? null, auditFile, this.#options.allowLocalhttp === true, Boolean(usable), usable?.signedIn === true);
      await browserContext.route('**/*', async (route) => {
        const request = route.request();
        const url = request.url();
        if (!/^https?:/i.test(url)) return route.continue();
        const isFixture = this.#options.allowLocalhttp === true && /^http:\/\/127\.0\.0\.1(:|\/)/.test(url);
        if (!isFixture && !isAllowlisted(url, context.allowlist)) return route.abort('blockedbyclient');
        // Heavy assets are dropped only when the step says it does not need them.
        // Aborting a merchant's own images breaks its layout, and a broken header
        // can cover the very button the run is about to click.
        if (run.heavyBlocked && ['image', 'font', 'media'].includes(request.resourceType())) return route.abort('blockedbyclient');
        return route.continue();
      });
      await run.audit('run_started', { city: context.city, device: context.device, resumed: Boolean(usable), signed_in: usable?.signedIn === true });
      return await work(run);
    } finally {
      await browserContext?.close().catch(() => undefined);
      if (!shared) await browser.close().catch(() => undefined);
    }
  }
}

/** Key material for saved sessions. Fixed length, no default: refuse to run without it. */
export function sessionKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.COMMERCE_SESSION_KEY;
  if (!raw) throw new Error('COMMERCE_SESSION_KEY is not configured');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('COMMERCE_SESSION_KEY must decode to 32 bytes');
  return key;
}
