/**
 * The piece Clerk cannot supply: an OAuth authorization server a browser client
 * can register itself against.
 *
 * Clerk publishes authorize, token and JWKS endpoints but no
 * `registration_endpoint`, so a client like claude.ai's connector has nothing to
 * register with and asks the person to paste a client id and secret. That is fine
 * once, and wrong for every person after.
 *
 * This facade sits in front. It advertises itself as the authorization server,
 * hands out a client id on demand, forwards the person to Clerk's own sign-in,
 * and proxies the code exchange with one Clerk application the operator created
 * — so the secret stays on the server and a caller only ever holds a public
 * client id it registered a second ago.
 *
 * Nothing here issues identity: every token it returns is Clerk's, signed by
 * Clerk, and verified as such by the MCP endpoint. This is a registration desk
 * and a switchboard, not an identity provider.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The issuer a guest token carries, which is how the MCP endpoint tells it from Clerk's. */
export const GUEST_ISSUER_PATH = '/oauth/guest';

export interface ClerkOAuthClient {
  /** The Clerk OAuth application the operator registered once. */
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface OAuthFacadeOptions {
  /** Where this server is reachable, https and without a trailing slash. */
  readonly publicUrl: string;
  /** The Clerk instance that signs people in. */
  readonly issuer: string;
  readonly client: ClerkOAuthClient | null;
  readonly scopes?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  /**
   * On a deployment where nothing can spend real money, a person can connect
   * without an account: the facade mints its own guest token instead of sending
   * them to Clerk. Off by default, and it must stay off where a rail is live.
   */
  readonly guest?: { readonly secret: string; readonly ttlSeconds?: number } | null;
}

export interface OAuthFacade {
  /** Answers the request when it belongs to the OAuth flow and returns true. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Who a bearer token names, when the facade is the one that minted it. */
  guestOf(token: string): GuestIdentity | null;
}

export interface GuestIdentity {
  readonly subject: string;
  readonly userRef: string;
}

const b64 = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/**
 * The guest token: our own signature, our own issuer, and nothing it can reach
 * that spends money. Verified here rather than by Clerk, which never saw it.
 */
export function verifyGuestToken(token: string, issuer: string, secret: string, now: number): GuestIdentity | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  const expected = sign(secret, `${header}.${payload}`);
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  let claims: { iss?: string; sub?: string; exp?: number };
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims;
  } catch {
    return null;
  }
  if (claims.iss !== issuer) return null;
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return null;
  if (typeof claims.sub !== 'string' || claims.sub === '') return null;
  return { subject: claims.sub, userRef: `guest:${claims.sub}` };
}

const CLIENT_TTL_MS = 60 * 60 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENTS = 500;

interface RegisteredClient {
  readonly id: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly at: number;
}

interface PendingFlow {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string | null;
  readonly scope: string;
  readonly at: number;
  /** The caller's S256 challenge, checked here when they come back with a code. */
  readonly challenge: string;
  /** This server's own verifier for the hop to Clerk, which is a confidential client. */
  readonly verifier: string;
}

interface IssuedCode {
  readonly clerkCode: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly at: number;
  used: boolean;
  /** Set when the facade minted this itself, without a Clerk sign-in. */
  readonly guest?: boolean;
  /** The caller's challenge, and the verifier this server sends to Clerk. */
  readonly challenge?: string;
  readonly verifier?: string;
}

/** RFC 7636: the challenge is the base64url SHA-256 of the verifier. */
function challengeOf(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

async function form(req: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await readText(req));
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function token(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * Whether the sign-in application this server advertises actually works with the
 * issuer it advertises. A client id from another Clerk instance is the failure
 * nobody can see otherwise: Clerk answers `invalid_client`, the person sees a raw
 * error page, and the server's own logs say nothing at all.
 *
 * Non-throwing by design — a deployment should still boot and answer when Clerk
 * is down or misconfigured, it should just say so.
 */
export async function checkSignInApplication(input: {
  issuer: string;
  publicUrl: string;
  client: ClerkOAuthClient | null;
  fetchImpl?: typeof fetch;
}): Promise<'ready' | 'not_configured' | 'unregistered' | 'unreachable'> {
  if (!input.client) return 'not_configured';
  const base = input.publicUrl.replace(/\/$/, '');
  const issuer = input.issuer.replace(/\/$/, '');
  const probe = new URL(`${issuer}/oauth/authorize`);
  probe.searchParams.set('client_id', input.client.clientId);
  probe.searchParams.set('redirect_uri', `${base}/oauth/callback`);
  probe.searchParams.set('response_type', 'code');
  probe.searchParams.set('scope', 'openid profile email');
  probe.searchParams.set('code_challenge', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  probe.searchParams.set('code_challenge_method', 'S256');
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(probe, { redirect: 'manual' });
    // A registered client is sent onward to the sign-in page, which is a redirect.
    if (response.status >= 300 && response.status < 400) return 'ready';
    const body = await response.text().catch(() => '');
    return body.includes('invalid_client') ? 'unregistered' : 'ready';
  } catch {
    return 'unreachable';
  }
}

export function createOAuthFacade(options: OAuthFacadeOptions): OAuthFacade {
  const base = options.publicUrl.replace(/\/$/, '');
  const issuer = options.issuer.replace(/\/$/, '');
  const scopes = options.scopes ?? ['openid', 'profile', 'email'];
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const clients = new Map<string, RegisteredClient>();
  const flows = new Map<string, PendingFlow>();
  const codes = new Map<string, IssuedCode>();

  const sweep = (at: number) => {
    for (const [id, client] of clients) if (at - client.at > CLIENT_TTL_MS) clients.delete(id);
    for (const [id, flow] of flows) if (at - flow.at > FLOW_TTL_MS) flows.delete(id);
    for (const [id, code] of codes) if (at - code.at > CODE_TTL_MS) codes.delete(id);
  };

  const metadata = () => ({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...scopes],
    service_documentation: `${base}/console`,
  });

  /** A client registers itself; the only thing checked is that its redirects are real URLs. */
  const register = async (req: IncomingMessage, res: ServerResponse) => {
    // Some clients post JSON and some post a form; one read, two parsers.
    const text = await readText(req);
    const body: Record<string, unknown> = text.trimStart().startsWith('{')
      ? safeJson(text) ?? {}
      : Object.fromEntries(new URLSearchParams(text));
    const requested = Array.isArray(body.redirect_uris)
      ? body.redirect_uris
      : typeof body.redirect_uris === 'string'
        ? String(body.redirect_uris).split(/[\s,]+/)
        : [];
    const redirectUris = requested.map((entry) => String(entry).trim()).filter((entry) => entry !== '');
    if (redirectUris.length === 0) {
      json(res, 400, { error: 'invalid_redirect_uri', error_description: 'at least one redirect_uri is required' });
      return;
    }
    for (const uri of redirectUris) {
      if (!isHttpUrl(uri)) {
        json(res, 400, { error: 'invalid_redirect_uri', error_description: `${uri} is not an http or https URL` });
        return;
      }
    }
    if (clients.size >= MAX_CLIENTS) {
      json(res, 429, { error: 'temporarily_unavailable', error_description: 'too many clients registered recently' });
      return;
    }
    const client: RegisteredClient = {
      id: `mcpc_${token()}`,
      name: typeof body.client_name === 'string' && body.client_name.trim() !== '' ? body.client_name.trim().slice(0, 80) : 'MCP client',
      redirectUris,
      at: now(),
    };
    clients.set(client.id, client);
    json(res, 201, {
      client_id: client.id,
      client_name: client.name,
      redirect_uris: [...client.redirectUris],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // A public client: the secret belongs to the server, not to whoever registered.
      token_endpoint_auth_method: 'none',
      scope: scopes.join(' '),
    });
  };

  const issueGuestToken = (subject: string, at: number): Record<string, unknown> => {
    const secret = (options.guest as { secret: string }).secret;
    const ttl = options.guest?.ttlSeconds ?? 12 * 60 * 60;
    const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64(JSON.stringify({
      iss: `${base}${GUEST_ISSUER_PATH}`,
      sub: subject,
      iat: Math.floor(at / 1000),
      exp: Math.floor(at / 1000) + ttl,
      scope: scopes.join(' '),
    }));
    return {
      access_token: `${header}.${payload}.${sign(secret, `${header}.${payload}`)}`,
      token_type: 'Bearer',
      expires_in: ttl,
      scope: scopes.join(' '),
    };
  };

  const authorize = async (res: ServerResponse, url: URL) => {
    const clientId = url.searchParams.get('client_id') ?? '';
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state');
    const challenge = url.searchParams.get('code_challenge') ?? '';
    const method = url.searchParams.get('code_challenge_method') ?? 'S256';
    const client = clients.get(clientId);
    const fail = (error: string, description: string) => {
      // Only bounce back to a redirect this client registered; anything else stays here.
      if (client && client.redirectUris.includes(redirectUri)) {
        const back = new URL(redirectUri);
        back.searchParams.set('error', error);
        back.searchParams.set('error_description', description);
        if (state) back.searchParams.set('state', state);
        redirect(res, back.toString());
        return;
      }
      json(res, 400, { error, error_description: description });
    };
    if (!client) return fail('invalid_client', 'this client is not registered');
    if (!client.redirectUris.includes(redirectUri)) return fail('invalid_request', 'that redirect_uri was not registered for this client');
    if (url.searchParams.get('response_type') !== 'code') return fail('unsupported_response_type', 'only the authorization code flow is served');
    if (challenge === '') return fail('invalid_request', 'PKCE is required: send a code_challenge');
    if (method !== 'S256') return fail('invalid_request', 'only the S256 code_challenge_method is served');

    // A real sign-in wins whenever there is one to offer: the person's wallets are
    // keyed to their account, so a throwaway identity would lose them. A guest
    // session is what a sandbox with no sign-in application falls back to.
    if (!options.client && options.guest) {
      const guestCode = token();
      codes.set(guestCode, { clerkCode: '', clientId, redirectUri, at: now(), used: false, guest: true });
      const direct = new URL(redirectUri);
      direct.searchParams.set('code', guestCode);
      if (state) direct.searchParams.set('state', state);
      redirect(res, direct.toString());
      return;
    }

    if (!options.client) return fail('temporarily_unavailable', 'this server has no sign-in application configured');
    // PKCE ends here, at the registration desk, and starts again for the hop to
    // Clerk with a verifier only this server knows. Forwarding the caller's
    // challenge upstream looks equivalent and is not: a hosted sign-in server that
    // ignores or re-derives the challenge then refuses the exchange, and the client
    // is left with a sign-in it completed and a token it cannot get.
    const flow = token();
    // 32 bytes of base64url is 43 characters, which is the RFC 7636 floor and what
    // a strict sign-in server checks before it will look at the verifier.
    const verifier = randomBytes(32).toString('base64url');
    flows.set(flow, {
      clientId, redirectUri, state, at: now(),
      scope: url.searchParams.get('scope') ?? scopes.join(' '),
      challenge, verifier,
    });
    const upstream = new URL(`${issuer}/oauth/authorize`);
    upstream.searchParams.set('client_id', options.client.clientId);
    upstream.searchParams.set('redirect_uri', `${base}/oauth/callback`);
    upstream.searchParams.set('response_type', 'code');
    upstream.searchParams.set('scope', scopes.join(' '));
    upstream.searchParams.set('state', flow);
    upstream.searchParams.set('code_challenge', challengeOf(verifier));
    upstream.searchParams.set('code_challenge_method', 'S256');
    redirect(res, upstream.toString());
  };

  const callback = (res: ServerResponse, url: URL) => {
    const flowId = url.searchParams.get('state') ?? '';
    const flow = flows.get(flowId);
    const clerkCode = url.searchParams.get('code');
    if (!flow) {
      json(res, 400, { error: 'invalid_request', error_description: 'this sign-in link expired; start again from the client' });
      return;
    }
    flows.delete(flowId);
    const back = new URL(flow.redirectUri);
    if (flow.state) back.searchParams.set('state', flow.state);
    if (url.searchParams.get('error') || !clerkCode) {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('error_description', url.searchParams.get('error_description') ?? 'the sign-in was not completed');
      redirect(res, back.toString());
      return;
    }
    const code = token();
    codes.set(code, {
      clerkCode, clientId: flow.clientId, redirectUri: flow.redirectUri, at: now(), used: false,
      challenge: flow.challenge, verifier: flow.verifier,
    });
    back.searchParams.set('code', code);
    redirect(res, back.toString());
  };

  /** The exchange, and the refresh, both forwarded to Clerk with the server's own credentials. */
  const exchange = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await form(req);
    const grant = body.get('grant_type') ?? '';
    // Only a Clerk exchange needs the sign-in application; a guest code does not.
    const basic = options.client
      ? Buffer.from(`${options.client.clientId}:${options.client.clientSecret}`).toString('base64')
      : '';
    const needsClient = () => {
      json(res, 400, { error: 'temporarily_unavailable', error_description: 'this server has no sign-in application configured' });
    };

    if (grant === 'authorization_code') {
      const code = body.get('code') ?? '';
      const issued = codes.get(code);
      if (!issued || issued.used) {
        json(res, 400, { error: 'invalid_grant', error_description: 'that code is not valid or was already used' });
        return;
      }
      issued.used = true;
      codes.delete(code);
      if (issued.guest) {
        const identity = `guest_${token().slice(0, 20)}`;
        json(res, 200, issueGuestToken(identity, now()));
        return;
      }
      const payload = new URLSearchParams({
        grant_type: 'authorization_code',
        code: issued.clerkCode,
        redirect_uri: `${base}/oauth/callback`,
      });
      // The caller's verifier is checked here, where its challenge is known, and
      // never forwarded: Clerk holds this server's challenge, not the caller's.
      const given = body.get('code_verifier') ?? '';
      if (issued.challenge !== undefined && (given === '' || !sameText(challengeOf(given), issued.challenge))) {
        json(res, 400, { error: 'invalid_grant', error_description: 'the PKCE code verifier does not match the code challenge' });
        return;
      }
      if (!options.client) return needsClient();
      if (issued.verifier) payload.set('code_verifier', issued.verifier);
      return forward(res, payload, basic, issued.verifier ? true : false);
    }
    if (grant === 'refresh_token' && options.guest) {
      // A guest has no Clerk session to refresh; the token is simply re-minted.
      const identity = `guest_${token().slice(0, 20)}`;
      json(res, 200, issueGuestToken(identity, now()));
      return;
    }
    if (grant === 'refresh_token') {
      const refresh = body.get('refresh_token') ?? '';
      if (refresh === '') {
        json(res, 400, { error: 'invalid_request', error_description: 'a refresh_token is required' });
        return;
      }
      if (!options.client) return needsClient();
      return forward(res, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }), basic);
    }
    json(res, 400, { error: 'unsupported_grant_type', error_description: `${grant || 'that grant'} is not served here` });
  };

  const forward = async (res: ServerResponse, payload: URLSearchParams, basic: string, retryWithoutVerifier = false) => {
    let response: Response;
    try {
      response = await fetchImpl(`${issuer}/oauth/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          authorization: `Basic ${basic}`,
        },
        body: payload.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      json(res, 502, { error: 'temporarily_unavailable', error_description: 'the sign-in server is unreachable' });
      return;
    }
    const text = await response.text();
    const refusal = safeJson(text);
    if (!response.ok) {
      // A sign-in server that took the challenge but will not take the matching
      // verifier is telling us it never bound one; the confidential hop does not
      // need PKCE, so ask once without it before failing the person.
      const mentionsPkce = text.toLowerCase().includes('code challenge') || text.toLowerCase().includes('code_verifier');
      if (retryWithoutVerifier && response.status === 400 && mentionsPkce && payload.has('code_verifier')) {
        payload.delete('code_verifier');
        await forward(res, payload, basic, false);
        return;
      }
      // Clerk's own error shape is what an OAuth client understands; pass it through.
      json(res, response.status === 400 ? 400 : 502, refusal ?? { error: 'invalid_grant', error_description: 'the sign-in server refused the exchange' });
      return;
    }
    const tokens = safeJson(text);
    if (!tokens) {
      json(res, 502, { error: 'invalid_grant', error_description: 'the sign-in server returned an unreadable answer' });
      return;
    }
    json(res, 200, tokens);
  };

  return {
    guestOf(token: string): GuestIdentity | null {
      // With a sign-in application configured, every session is the person's own
      // account and a guest token is not one this server issues.
      if (!options.guest || options.client) return null;
      return verifyGuestToken(token, `${base}${GUEST_ISSUER_PATH}`, options.guest.secret, now());
    },

    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? '/', base);
      const route = url.pathname.replace(/\/$/, '') || '/';
      const at = now();
      sweep(at);

      if (route === '/.well-known/oauth-authorization-server') {
        json(res, 200, metadata());
        return true;
      }
      if (route === '/oauth/register') {
        if (req.method !== 'POST') {
          json(res, 405, { error: 'method_not_allowed', error_description: 'register with POST' });
          return true;
        }
        await register(req, res);
        return true;
      }
      if (route === '/oauth/authorize') {
        if (req.method !== 'GET') {
          json(res, 405, { error: 'method_not_allowed', error_description: 'authorize with GET' });
          return true;
        }
        await authorize(res, url);
        return true;
      }
      if (route === '/oauth/callback') {
        callback(res, url);
        return true;
      }
      if (route === '/oauth/token') {
        if (req.method !== 'POST') {
          json(res, 405, { error: 'method_not_allowed', error_description: 'exchange a code with POST' });
          return true;
        }
        await exchange(req, res);
        return true;
      }
      return false;
    },
  };
}

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: string[] = [];
  let size = 0;
  for await (const chunk of req) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    size += text.length;
    if (size > 16 * 1024) break;
    chunks.push(text);
  }
  return chunks.join('');
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
