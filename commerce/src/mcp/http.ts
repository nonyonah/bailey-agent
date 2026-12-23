/**
 * The remote MCP endpoint: the same tools the stdio server exposes, served over
 * HTTP so a browser-based client — claude.ai's custom connectors, or anything
 * else that speaks MCP over a URL — can use them without running anything.
 *
 * Two halves. `/.well-known/oauth-protected-resource` tells a client which
 * authorization server to send the person to; `/mcp` refuses anything without a
 * verified Clerk token, and files every call under the person that token names.
 * A caller who is not signed in gets a 401 that points at the metadata, which is
 * how OAuth-capable clients start the sign-in instead of failing.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { CommerceError } from '../core/errors.ts';
import { ClerkVerifier, protectedResourceMetadata, unauthorizedResponse, type ClerkConfig } from './clerk.ts';
import { createOAuthFacade, type ClerkOAuthClient, type OAuthFacade } from './oauth.ts';
import { createMcpServer } from './server.ts';

export interface McpHttpOptions {
  /** Where this endpoint is reachable, such as https://mcp.example.com. */
  readonly publicUrl: string;
  /** The commerce API the tools call; loopback when the server hosts it itself. */
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly clerk: ClerkConfig;
  /**
   * The Clerk OAuth application the server registered once. When present, this
   * server advertises itself as the authorization server and registers clients
   * on demand, so a person never pastes a client id and secret to connect.
   */
  readonly oauthClient?: ClerkOAuthClient | null;
  /** Guest sessions, when the deployment is a sandbox: connect without an account. */
  readonly guest?: { readonly secret: string; readonly ttlSeconds?: number } | null;
  /** False when Solana is switched off: the instructions say only Base is in use. */
  readonly solanaEnabled?: boolean;
  readonly path?: string;
  readonly now?: () => number;
}

const MAX_BODY = 4 * 1024 * 1024;

function resourceMetadataPath(path: string): string {
  return `/.well-known/oauth-protected-resource${path}`;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_BODY) throw new CommerceError('invalid_input', 'the request body is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function bearerOf(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string).trim() : null;
}

export interface McpHttp {
  /** Answers the request when it belongs to MCP and returns true; otherwise false. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export function createMcpHttp(options: McpHttpOptions): McpHttp {
  const path = options.path ?? '/mcp';
  const base = options.publicUrl.replace(/\/$/, '');
  const resource = `${base}${path}`;
  const metadataPath = resourceMetadataPath(path);
  const legacyMetadataPath = resourceMetadataPath('');
  // Clerk's tokens are checked for issuer and signature; `aud` is only checked when
  // the operator names the value Clerk stamps there, because a guessed audience
  // rejects every token a person actually signs in with.
  const verifier = new ClerkVerifier({ ...options.clerk }, options.now ?? Date.now);

  // With the facade on, this server is the authorization server a client talks to;
  // Clerk is where the person actually signs in, one hop behind.
  // A facade exists when it can do something for a caller: register a client for
  // Clerk, or hand out a guest session when there is no sign-in to send anyone to.
  const facade: OAuthFacade | null = options.oauthClient || options.guest
    ? createOAuthFacade({
        publicUrl: base,
        issuer: verifier.issuer,
        client: options.oauthClient ?? null,
        ...(options.guest ? { guest: options.guest } : {}),
        ...(options.now ? { now: options.now } : {}),
      })
    : null;

  const metadata = () =>
    protectedResourceMetadata({ resource, authorizationServer: facade ? base : verifier.issuer });

  return {
    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? '/', base);
      const route = url.pathname.replace(/\/$/, '') || '/';

      // Registration and the sign-in dance come before any authorization check.
      if (facade && (await facade.handle(req, res))) return true;

      if (route === metadataPath || route === legacyMetadataPath) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          json(res, 405, { error: 'method_not_allowed', message: 'read this document with GET' });
          return true;
        }
        json(res, 200, metadata());
        return true;
      }
      if (route !== path) return false;

      const unauthorized = (message: string) => {
        const response = unauthorizedResponse({ resourceMetadataUrl: `${base}${metadataPath}`, message });
        const payload = Buffer.from(JSON.stringify({ error: 'unauthorized', message }));
        res.writeHead(response.status, {
          'content-type': 'application/json',
          'content-length': payload.length,
          'www-authenticate': `Bearer resource_metadata="${base}${metadataPath}"`,
        });
        res.end(payload);
      };

      const token = bearerOf(req.headers.authorization);
      if (!token) {
        unauthorized('sign in to use these tools');
        return true;
      }

      let caller;
      try {
        // A guest token was minted by this server a moment ago, so it is checked
        // here; everything else is Clerk's and is checked against Clerk's keys.
        const guest = facade?.guestOf(token) ?? null;
        caller = guest ?? (await verifier.verify(token));
      } catch (error) {
        unauthorized(error instanceof Error ? error.message : 'the access token was not accepted');
        return true;
      }

      let body: Buffer | undefined;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        try {
          body = await readBody(req);
        } catch (error) {
          json(res, 413, { error: 'invalid_input', message: error instanceof Error ? error.message : 'body too large' });
          return true;
        }
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) headers.append(name, item);
        else headers.set(name, value);
      }

      const request = new Request(resource + (url.search || ''), {
        method: req.method ?? 'GET',
        headers,
        ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      });

      const handler = createMcpHandler(() => createMcpServer({
        baseUrl: options.apiUrl,
        apiKey: options.apiKey,
        defaultUserRef: caller.userRef,
        client: 'mcp',
        ...(options.solanaEnabled === undefined ? {} : { solanaEnabled: options.solanaEnabled }),
      }), { responseMode: 'auto' });

      let response: Response;
      try {
        response = await handler.fetch(request, {
          authInfo: { token, clientId: caller.subject, scopes: [] },
        });
      } catch (error) {
        json(res, 500, {
          error: 'internal',
          message: error instanceof Error ? error.message : 'the tool call failed',
        });
        return true;
      } finally {
        void handler.close();
      }

      const out = Buffer.from(await response.arrayBuffer());
      const outHeaders: Record<string, string | string[]> = { 'content-length': String(out.length) };
      response.headers.forEach((value, name) => {
        if (name === 'content-length' || name === 'content-encoding' || name === 'transfer-encoding') return;
        outHeaders[name] = value;
      });
      res.writeHead(response.status, outHeaders);
      res.end(out);
      return true;
    },
  };
}
