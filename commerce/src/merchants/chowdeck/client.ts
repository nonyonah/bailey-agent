/**
 * Chowdeck's MCP server, spoken directly.
 *
 * Streamable HTTP: one POST per JSON-RPC message, the answer either JSON or an
 * event stream, and a session id the server hands back on initialize. Tool calls
 * run as the customer whose OAuth token is presented, so the token is read fresh
 * for every request — a connection can outlive the hour an access token lasts.
 */
import { CommerceError } from '../../core/errors.ts';

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface McpContent {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface McpToolResult {
  readonly content: readonly McpContent[];
  readonly isError: boolean;
  readonly structured?: unknown;
}

export interface ChowdeckClientOptions {
  /** The exact MCP endpoint. */
  readonly endpoint: string;
  /** The customer's access token, or a function that returns a fresh one. */
  readonly accessToken: string | (() => Promise<string>);
  readonly fetchImpl?: typeof fetch;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly protocolVersion?: string;
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

/** The JSON-RPC answer inside an event stream, or the plain body. */
function pickMessage(text: string, contentType: string, id: number): Record<string, unknown> {
  if (contentType.includes('text/event-stream')) {
    const events = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line !== '');
    for (const event of events) {
      try {
        const parsed = JSON.parse(event) as Record<string, unknown>;
        if (parsed.id === id) return parsed;
      } catch {
        // A keep-alive or a partial event is not an answer.
      }
    }
    throw new CommerceError('store_unavailable', 'Chowdeck sent an event stream with no answer in it');
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new CommerceError('store_unavailable', 'Chowdeck answered with something that is not JSON', {
      body: text.slice(0, 200),
    });
  }
}

/**
 * What a refusal means, in words a person can act on.
 *
 * The server answers in three shapes and only one of them is a sentence: a failed
 * status with a message and sometimes a shortfall, a JSON-RPC validation error
 * naming a field, and a bare string. Each is turned into one line, with the raw
 * answer kept in the error's details so nothing is lost.
 */
function refusal(tool: string, said: string): CommerceError {
  const trimmed = said.trim();
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed) as {
        message?: string;
        code?: number;
        data?: { shortfall?: number; currency?: string };
      };
      const message = String(body.message ?? '').trim();
      const shortfall = body.data?.shortfall;
      if (/insufficient funds/i.test(message) && typeof shortfall === 'number') {
        const amount = body.data?.currency === 'NGN' || body.data?.currency === undefined
          ? `₦${(shortfall / 100).toLocaleString('en-NG')}`
          : `${(shortfall / 100).toLocaleString()} ${body.data.currency}`;
        return new CommerceError(
          'payment_failed',
          `Chowdeck could not price this order: the wallet is ${amount} short. Top it up in the Chowdeck app, or add a card there, and try again.`,
          { tool, code: body.code ?? null, shortfall: shortfall ?? null, currency: body.data?.currency ?? null },
        );
      }
      if (message !== '') {
        return new CommerceError('merchant_unsupported', `Chowdeck could not do this: ${message}`, { tool, code: body.code ?? null });
      }
    } catch {
      // Not JSON after all; fall through to the plain text.
    }
  }
  const validation = /MCP error -326\d+: (?:Input validation error: )?Invalid arguments for tool \w+: ([\s\S]*)/.exec(trimmed);
  if (validation) {
    const first = String(validation[1]).split('\n')[0] ?? '';
    return new CommerceError(
      'merchant_unsupported',
      `Chowdeck rejected the request: ${first.replace(/^Invalid input: /, '').trim() || 'the arguments did not fit'}`,
      { tool, detail: validation[1]?.slice(0, 500) ?? null },
    );
  }
  return new CommerceError('merchant_unsupported', `Chowdeck could not do this: ${trimmed.slice(0, 200) || 'no reason given'}`, { tool });
}

export class ChowdeckMcpClient {
  readonly #options: ChowdeckClientOptions;
  #sessionId: string | null = null;
  #nextId = 1;
  #initialized = false;
  #protocolVersion: string | null = null;

  constructor(options: ChowdeckClientOptions) {
    this.#options = options;
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  get protocolVersion(): string | null {
    return this.#protocolVersion;
  }

  async #token(): Promise<string> {
    const token = this.#options.accessToken;
    return typeof token === 'function' ? token() : token;
  }

  async #post(body: Record<string, unknown>, id: number | null): Promise<{ message: Record<string, unknown>; response: Response }> {
    const doFetch = this.#options.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${await this.#token()}`,
    };
    if (this.#sessionId) headers['mcp-session-id'] = this.#sessionId;
    if (this.#protocolVersion) headers['mcp-protocol-version'] = this.#protocolVersion;
    const response = await doFetch(this.#options.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }).catch((error: unknown) => {
      throw new CommerceError(
        'store_unavailable',
        `Chowdeck could not be reached: ${error instanceof Error ? error.message : 'the request failed'}`,
      );
    });
    const session = response.headers.get('mcp-session-id');
    if (session) this.#sessionId = session;
    if (response.status === 401) {
      const challenge = response.headers.get('www-authenticate') ?? '';
      throw new CommerceError('unauthorized', 'Chowdeck refused the token; the customer has to authorize again', {
        challenge: challenge.slice(0, 200),
      });
    }
    // A notification is acknowledged with 202 and no body.
    if (id === null) {
      if (!response.ok) {
        throw new CommerceError('store_unavailable', `Chowdeck refused a notification: HTTP ${response.status}`);
      }
      return { message: {}, response };
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      throw new CommerceError('store_unavailable', `Chowdeck answered HTTP ${response.status}`, { body: text.slice(0, 200) });
    }
    const message = pickMessage(text, response.headers.get('content-type') ?? '', id);
    if (message.error) {
      const error = message.error as Record<string, unknown>;
      throw refusal(String(body.method ?? 'the request'), String(error.message ?? ''));
    }
    return { message, response };
  }

  /** One initialize, then the notification the protocol expects. */
  async initialize(): Promise<{ serverInfo: Record<string, unknown>; protocolVersion: string }> {
    const id = this.#nextId++;
    const { message } = await this.#post(
      {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: this.#options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.#options.clientInfo ?? { name: 'bailey-commerce', version: '1' },
        },
      },
      id,
    );
    const result = (message.result ?? {}) as Record<string, unknown>;
    this.#protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : null;
    this.#initialized = true;
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, null);
    return {
      serverInfo: (result.serverInfo ?? {}) as Record<string, unknown>,
      protocolVersion: this.#protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
    };
  }

  async listTools(): Promise<readonly McpTool[]> {
    if (!this.#initialized) await this.initialize();
    const id = this.#nextId++;
    const { message } = await this.#post({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }, id);
    const result = (message.result ?? {}) as Record<string, unknown>;
    const tools = Array.isArray(result.tools) ? result.tools : [];
    return tools.map((tool) => {
      const entry = tool as Record<string, unknown>;
      return {
        name: String(entry.name ?? ''),
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        ...(typeof entry.inputSchema === 'object' && entry.inputSchema !== null
          ? { inputSchema: entry.inputSchema as Record<string, unknown> }
          : {}),
      };
    });
  }

  /** Call one tool and return what it said, refusing a tool error as a failure. */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    if (!this.#initialized) await this.initialize();
    const id = this.#nextId++;
    const { message } = await this.#post(
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
      id,
    );
    const result = (message.result ?? {}) as Record<string, unknown>;
    const content = Array.isArray(result.content) ? (result.content as McpContent[]) : [];
    const isError = result.isError === true;
    if (isError) {
      const said = content.map((entry) => entry.text ?? '').filter(Boolean).join(' ');
      throw refusal(name, said);
    }
    return {
      content,
      isError,
      ...(result.structuredContent !== undefined ? { structured: result.structuredContent } : {}),
    };
  }

  /** Release the session, when the server gave one. */
  async close(): Promise<void> {
    if (!this.#sessionId) return;
    const doFetch = this.#options.fetchImpl ?? fetch;
    await doFetch(this.#options.endpoint, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${await this.#token()}`,
        'mcp-session-id': this.#sessionId,
      },
    }).catch(() => undefined);
    this.#sessionId = null;
    this.#initialized = false;
  }
}
