/**
 * The WhatsApp door: one HTTP server that takes Meta's webhooks, answers the
 * person through the model and the commerce tools, and redirects the short
 * links the templates carry.
 *
 * The order of an inbound message: claim its id, open the 24-hour window, find
 * out whose account it is, let the model work the commerce tools (each step
 * link goes out by itself the moment the API returns it), send the answer, then
 * keep the whole exchange as the session. One person's messages are handled in
 * order; Meta gets its 200 at once, before any of that starts.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CommerceClient } from '../../commerce/src/sdk/client.ts';
import type { ChatCompleter, ChatMessage } from './agent/llm.ts';
import { FALLBACK_REPLY, runAgent } from './agent/loop.ts';
import { IDENTITY_WHY } from '../../commerce/src/core/identityprompt.ts';
import { buildSystemPrompt } from './agent/prompt.ts';
import { createToolbox } from './agent/tools.ts';
import type { People } from './identity.ts';
import { PersonQueue } from './queue.ts';
import type { AgentStore } from './store.ts';
import { splitText, type WhatsAppClient } from './whatsapp/client.ts';
import { parseInbound, verifyChallenge, verifySignature, type InboundMessage } from './whatsapp/webhook.ts';

/** How many earlier messages go to the model with a new one. */
export const HISTORY_LIMIT = 40;
/** How much of a conversation is kept at all; older turns fall off the front. */
export const SESSION_LIMIT = 120;

const MAX_WEBHOOK_BYTES = 1024 * 1024;

export interface AgentServerOptions {
  readonly whatsapp: WhatsAppClient;
  readonly store: AgentStore;
  readonly people: People;
  readonly model: ChatCompleter;
  readonly commerce: CommerceClient;
  readonly verifyToken: string;
  readonly appSecret: string;
  readonly solanaEnabled?: boolean;
  readonly maxSteps?: number;
  readonly historyLimit?: number;
  readonly sessionLimit?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly queue?: PersonQueue;
  /** Where listen() binds; tests leave both out and get a free port on loopback. */
  readonly listenHost?: string;
  readonly listenPort?: number;
}

export interface AgentService {
  readonly server: Server;
  readonly queue: PersonQueue;
  /** Handle one inbound message as the queue would; exposed for tests. */
  handleInbound(message: InboundMessage): Promise<void>;
  listen(): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

/**
 * The tail of a conversation to send with a new message: never so long that an
 * orphaned tool result is the first thing the model reads, because a tool
 * message with no call before it is refused by every chat API.
 */
export function trimHistory(messages: readonly ChatMessage[], limit: number): ChatMessage[] {
  if (messages.length <= limit) return [...messages];
  let start = messages.length - limit;
  while (start < messages.length && messages[start]?.role === 'tool') start += 1;
  return messages.slice(start);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(raw) });
  response.end(raw);
}

function sendText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_WEBHOOK_BYTES) throw new Error('the webhook body is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function createAgentService(options: AgentServerOptions): AgentService {
  const now = options.now ?? Date.now;
  const queue = options.queue ?? new PersonQueue();
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const historyLimit = options.historyLimit ?? HISTORY_LIMIT;
  const sessionLimit = options.sessionLimit ?? SESSION_LIMIT;
  const maxSteps = options.maxSteps ?? 8;

  async function handleInbound(message: InboundMessage): Promise<void> {
    const at = now();
    // A redelivery of the same message id is not a second message.
    if (!(await options.store.claimMessage(message.id, message.from, at))) return;
    await options.store.touchInbound(message.from, at);
    await options.whatsapp.typing(message.id).catch((error: unknown) => {
      log(`typing indicator for ${message.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const text = (message.text ?? '').trim();
    if (text === '') {
      await options.whatsapp.sendText(
        message.from,
        'I can only read text messages for now — type what you need and I will help.',
      );
      return;
    }
    const userRef = await options.people.ensure(message.from, at);
    const session = await options.store.session(message.from);
    // A first open is the moment to say why a flight needs an identity check,
    // before the person asks for one and before a store refuses the seat.
    // A missing route, or a person with no card account yet, must not fail the message.
    let identityNote: string | undefined;
    if (session.messages.length === 0) {
      const read = await options.commerce.identity(userRef).catch(() => null);
      if (read && read.status !== 'approved') {
        const why = read.why || IDENTITY_WHY;
        if (read.verification_url) {
          await options.whatsapp.sendText(message.from, read.verification_url).catch((error: unknown) => {
            log(`identity link for ${message.from} failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          identityNote = `This is the person’s first message, and their identity check is not approved. The verification link was already sent as its own message. Before you answer anything else, explain why in these words: “${why}” Do not write a URL, and do not ask for an ID, a selfie or a document in chat.`;
        } else {
          identityNote = `This is the person’s first message, and their identity check is not approved. Before you answer anything else, explain why in these words: “${why}” There is no page to send yet; it arrives at the first checkout that needs it. Do not ask for an ID, a selfie or a document in chat.`;
        }
      }
    }
    const toolbox = createToolbox({ client: options.commerce, userRef });
    const result = await runAgent({
      model: options.model,
      system: buildSystemPrompt({
        now: new Date(at),
        name: message.name,
        ...(options.solanaEnabled === undefined ? {} : { solanaEnabled: options.solanaEnabled }),
        ...(identityNote === undefined ? {} : { identityNote }),
      }),
      history: trimHistory(session.messages, historyLimit),
      userText: text,
      tools: toolbox.definitions,
      run: (name, args) => toolbox.run(name, args),
      deliver: async (links) => {
        // Each link is its own message, straight from the tool result, in the
        // order the result carried them.
        for (const link of links) await options.whatsapp.sendText(message.from, link.url);
      },
      maxSteps,
    });
    for (const chunk of splitText(result.reply)) await options.whatsapp.sendText(message.from, chunk);
    await options.store.saveSession(message.from, trimHistory([...session.messages, ...result.messages], sessionLimit), now());
  }

  function fail(message: InboundMessage, error: unknown): void {
    log(`message ${message.id} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    void options.whatsapp.sendText(message.from, FALLBACK_REPLY).catch(() => undefined);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && path === '/healthz') {
      sendJson(response, 200, {
        ok: true,
        at: new Date(now()).toISOString(),
        ...(process.env.RENDER_GIT_COMMIT ? { commit: process.env.RENDER_GIT_COMMIT.slice(0, 7) } : {}),
      });
      return;
    }

    if (path === '/whatsapp/webhook') {
      if (method === 'GET') {
        const challenge = verifyChallenge(url.searchParams, options.verifyToken);
        if (challenge === null) {
          sendText(response, 403, 'forbidden');
          return;
        }
        sendText(response, 200, challenge);
        return;
      }
      if (method === 'POST') {
        const raw = await readBody(request);
        const header = request.headers['x-hub-signature-256'];
        const signature = Array.isArray(header) ? header[0] : header;
        if (!verifySignature(raw, signature, options.appSecret)) {
          sendJson(response, 401, { error: 'unauthorized', message: 'the webhook signature did not match' });
          return;
        }
        let payload: unknown = null;
        try {
          payload = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(response, 400, { error: 'invalid_input', message: 'the webhook body is not JSON' });
          return;
        }
        // Meta wants its answer at once; the person's reply arrives when the
        // model and the shops are done, not as part of this response.
        sendText(response, 200, 'EVENT_RECEIVED');
        for (const message of parseInbound(payload)) {
          void queue.run(message.from, () => handleInbound(message)).catch((error: unknown) => fail(message, error));
        }
        return;
      }
      response.writeHead(405, { allow: 'GET, POST' });
      response.end();
      return;
    }

    if (method === 'GET' && path.startsWith('/a/')) {
      const token = path.slice('/a/'.length);
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(token)) {
        sendText(response, 404, 'not found');
        return;
      }
      const target = await options.store.linkTarget(token, now());
      if (target === null) {
        sendText(response, 404, 'this link has expired or was never made');
        return;
      }
      response.writeHead(302, { location: target, 'cache-control': 'no-store' });
      response.end();
      return;
    }

    sendJson(response, 404, { error: 'not_found', message: 'nothing lives at that address' });
  }

  const server = createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      log(`request ${request.method ?? '?'} ${request.url ?? '?'} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent) sendJson(response, 500, { error: 'internal', message: 'the request failed' });
      else response.end();
    });
  });

  return {
    server,
    queue,
    handleInbound,
    async listen() {
      const host = options.listenHost ?? '127.0.0.1';
      const port = options.listenPort ?? 0;
      await new Promise<void>((resolve) => server.listen(port, host, resolve));
      const address = server.address() as AddressInfo | null;
      const bound = address?.port ?? port;
      return { url: `http://${host}:${bound}`, port: bound };
    },
    async close() {
      await queue.idle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
