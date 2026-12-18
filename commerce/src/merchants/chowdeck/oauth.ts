/**
 * Chowdeck's OAuth, as its MCP server documents it.
 *
 * The dashboard test key opens the simulation console; it is not a bearer token.
 * MCP calls run as a signed-in customer, so every connection starts with OAuth
 * authorization code + PKCE against the environment's own issuer, and the token
 * that comes back is scoped to that customer and that resource. Nothing here holds
 * a credential: the caller stores what these functions return.
 */
import { createHash, randomBytes } from 'node:crypto';
import { CommerceError } from '../../core/errors.ts';

export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported?: readonly string[];
}

export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly scopes_supported?: readonly string[];
  readonly code_challenge_methods_supported?: readonly string[];
}

export interface ChowdeckEnvironment {
  /** The exact MCP endpoint, which is also the OAuth `resource`. */
  readonly resource: string;
  /** Where the protected-resource and authorization-server metadata live. */
  readonly issuer: string;
}

export const CHOWDECK_PRODUCTION: ChowdeckEnvironment = {
  resource: 'https://api.chowdeck.com/mcp',
  issuer: 'https://api.chowdeck.com',
};

/**
 * Where the store sends the person back.
 *
 * Not `/oauth/callback`: this service is also an OAuth server for the agents that
 * connect to Bailey, and that path belongs to it. Two flows sharing one callback
 * meant the store's sign-in was answered by the agent sign-in's handler — which
 * knew nothing of the state and refused every connection with "this sign-in link
 * expired". One path per flow.
 */
export const CHOWDECK_CALLBACK_PATH = '/oauth/chowdeck/callback';

export const CHOWDECK_SANDBOX: ChowdeckEnvironment = {
  resource: 'https://console-api.chowdeck.com/mcp',
  issuer: 'https://console-api.chowdeck.com',
};

/** The permissions the ordering flow needs, in the order the docs list them. */
export const CHOWDECK_SCOPES = [
  'addresses:read',
  'addresses:write',
  'catalog:read',
  'cart:write',
  'checkout:write',
  'orders:read',
] as const;

export interface ChowdeckTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  /** Epoch milliseconds. Chowdeck's access tokens last an hour. */
  readonly expiresAt: number;
  readonly scope: string | null;
  readonly resource: string;
}

export interface Pkce {
  readonly verifier: string;
  readonly challenge: string;
}

/** A fresh verifier and its S256 challenge. */
export function pkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function readJson(response: Response, what: string): Promise<Record<string, unknown>> {
  const text = await response.text().catch(() => '');
  let body: unknown;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new CommerceError('store_unavailable', `Chowdeck answered ${what} with something that is not JSON`, {
      status: response.status,
      body: text.slice(0, 200),
    });
  }
  if (!response.ok) {
    const message = typeof body === 'object' && body !== null && 'error_description' in body
      ? String((body as Record<string, unknown>).error_description)
      : typeof body === 'object' && body !== null && 'error' in body
        ? String((body as Record<string, unknown>).error)
        : `HTTP ${response.status}`;
    throw new CommerceError('store_unavailable', `Chowdeck refused ${what}: ${message}`, { status: response.status });
  }
  return body as Record<string, unknown>;
}

/** Both metadata documents, read from the environment's own well-known URLs. */
export async function discover(
  environment: ChowdeckEnvironment,
  fetchImpl: typeof fetch = fetch,
): Promise<{ resource: ProtectedResourceMetadata; server: AuthorizationServerMetadata }> {
  const resourceUrl = `${environment.issuer}/.well-known/oauth-protected-resource/mcp`;
  const serverUrl = `${environment.issuer}/.well-known/oauth-authorization-server`;
  const [resource, server] = await Promise.all([
    fetchImpl(resourceUrl, { headers: { accept: 'application/json' } }).then((response) => readJson(response, 'resource metadata')),
    fetchImpl(serverUrl, { headers: { accept: 'application/json' } }).then((response) => readJson(response, 'authorization metadata')),
  ]);
  const authorizationEndpoint = String(server.authorization_endpoint ?? '');
  const tokenEndpoint = String(server.token_endpoint ?? '');
  if (authorizationEndpoint === '' || tokenEndpoint === '') {
    throw new CommerceError('store_unavailable', 'Chowdeck advertised no authorization or token endpoint');
  }
  const methods = Array.isArray(server.code_challenge_methods_supported)
    ? server.code_challenge_methods_supported.map(String)
    : [];
  if (methods.length > 0 && !methods.includes('S256')) {
    throw new CommerceError('merchant_unsupported', 'Chowdeck advertised no S256 PKCE, which this client requires');
  }
  return {
    resource: {
      resource: String(resource.resource ?? environment.resource),
      authorization_servers: Array.isArray(resource.authorization_servers) ? resource.authorization_servers.map(String) : [],
      ...(Array.isArray(resource.scopes_supported) ? { scopes_supported: resource.scopes_supported.map(String) } : {}),
    },
    server: {
      issuer: String(server.issuer ?? environment.issuer),
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      ...(Array.isArray(server.scopes_supported) ? { scopes_supported: server.scopes_supported.map(String) } : {}),
      ...(methods.length > 0 ? { code_challenge_methods_supported: methods } : {}),
    },
  };
}

export interface AuthorizeInput {
  readonly server: AuthorizationServerMetadata;
  readonly resource: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly pkce: Pkce;
  readonly state: string;
}

/** Where the customer signs in and consents. */
export function authorizationUrl(input: AuthorizeInput): string {
  const url = new URL(input.server.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('resource', input.resource);
  url.searchParams.set('scope', input.scopes.join(' '));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', input.pkce.challenge);
  url.searchParams.set('state', input.state);
  return url.toString();
}

function tokensFrom(body: Record<string, unknown>, resource: string, now: number): ChowdeckTokens {
  const accessToken = String(body.access_token ?? '');
  if (accessToken === '') throw new CommerceError('store_unavailable', 'Chowdeck answered without an access token');
  const expiresIn = Number(body.expires_in ?? 3600);
  return {
    accessToken,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : null,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    scope: typeof body.scope === 'string' ? body.scope : null,
    resource,
  };
}

export interface ExchangeInput {
  readonly server: AuthorizationServerMetadata;
  readonly resource: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly verifier: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

/** Trade the authorization code for the customer's tokens. */
export async function exchangeCode(input: ExchangeInput): Promise<ChowdeckTokens> {
  const doFetch = input.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    resource: input.resource,
    code: input.code,
    code_verifier: input.verifier,
  });
  const response = await doFetch(input.server.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const body = await readJson(response, 'the code exchange');
  return tokensFrom(body, input.resource, (input.now ?? Date.now)());
}

export interface RefreshInput {
  readonly server: AuthorizationServerMetadata;
  readonly resource: string;
  readonly clientId: string;
  readonly refreshToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

/** Refresh tokens rotate: the caller must store the new pair together. */
export async function refreshTokens(input: RefreshInput): Promise<ChowdeckTokens> {
  const doFetch = input.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: input.clientId,
    resource: input.resource,
    refresh_token: input.refreshToken,
  });
  const response = await doFetch(input.server.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const body = await readJson(response, 'the token refresh');
  return tokensFrom(body, input.resource, (input.now ?? Date.now)());
}

/** The Client ID Metadata Document, served at the URL used as the client id. */
export function clientMetadataDocument(input: {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly applicationType?: 'web' | 'native';
}): Record<string, unknown> {
  return {
    client_id: input.clientId,
    client_name: input.clientName,
    application_type: input.applicationType ?? 'web',
    redirect_uris: [...input.redirectUris],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}
