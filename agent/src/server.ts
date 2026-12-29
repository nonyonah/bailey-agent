/**
 * The doors: one HTTP server that takes Meta's WhatsApp webhooks and Photon's
 * signed webhooks, answers the person through the model and the commerce
 * tools, and redirects the short links the templates carry.
 *
 * The order of an inbound message: claim its id, open the 24-hour window, find
 * out whose account it is, let the model work the commerce tools (each step
 * link goes out by itself the moment the API returns it), send the answer, then
 * keep the whole exchange as the session. One person's messages are handled in
 * order; the webhook gets its 200 at once, before any of that starts.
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
import type { PhotonClient } from './photon/client.ts';
import { parsePhotonInbound, photonAlias, verifyPhotonSignature, type PhotonInbound } from './photon/webhook.ts';
import { PersonQueue } from './queue.ts';
import type { AgentStore } from './store.ts';
import { splitText, type WhatsAppClient } from './whatsapp/client.ts';
import { parseInbound, verifyChallenge, verifySignature, type InboundMessage } from './whatsapp/webhook.ts';

/** How many earlier messages go to the model with a new one. */
export const HISTORY_LIMIT = 40;
/** How much of a conversation is kept at all; older turns fall off the front. */
export const SESSION_LIMIT = 120;

const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Where a reply goes: the WhatsApp number or the Photon Space the person wrote in. */
export interface ReplyChannel {
  sendText(text: string): Promise<unknown>;
  typing(): Promise<void>;
}

export interface PhotonChannelOptions {
  readonly client: PhotonClient;
  /** The destination's `whsec_…` signing secret. */
  readonly webhookSecret: string;
  /** Our agent user id in Photon (`receivedBy.id`): an event naming another is refused. */
  readonly senderId?: string;
}

export interface AgentServerOptions {
  readonly whatsapp?: WhatsAppClient;
  readonly verifyToken?: string;
  readonly appSecret?: string;
  readonly photon?: PhotonChannelOptions;
  readonly store: AgentStore;
  readonly people: People;
  readonly model: ChatCompleter;
  readonly commerce: CommerceClient;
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
  /** Handle one inbound WhatsApp message as the queue would; exposed for tests. */
  handleInbound(message: InboundMessage, reply?: ReplyChannel): Promise<void>;
  /** Handle one inbound Photon message as the queue would; exposed for tests. */
  handlePhoton(message: PhotonInbound): Promise<void>;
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

function headerOf(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The chat surface's own name, for the prompt. */
export function channelName(platform: string): string {
  const key = platform.trim().toLowerCase();
  if (key === 'imessage') return 'iMessage';
  if (key === 'whatsapp' || key === 'whatsapp_business') return 'WhatsApp';
  return platform.trim() || 'chat';
}

interface Turn {
  readonly id: string;
  /** The identity alias: wa_id digits for WhatsApp, `photon:<platform>:<handle>` for Photon. */
  readonly alias: string;
  readonly name: string | null;
  readonly text: string | null;
  readonly channel: string;
  readonly reply: ReplyChannel;
}

export function createAgentService(options: AgentServerOptions): AgentService {
  const now = options.now ?? Date.now;
  const queue = options.queue ?? new PersonQueue();
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const historyLimit = options.historyLimit ?? HISTORY_LIMIT;
  const sessionLimit = options.sessionLimit ?? SESSION_LIMIT;
  const maxSteps = options.maxSteps ?? 8;

  async function handleTurn(turn: Turn): Promise<void> {
    const at = now();
    // A redelivery of the same message id is not a second message.
    if (!(await options.store.claimMessage(turn.id, turn.alias, at))) return;
    await options.store.touchInbound(turn.alias, at);
    await turn.reply.typing().catch((error: unknown) => {
      log(`typing indicator for ${turn.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const text = (turn.text ?? '').trim();
    if (text === '') {
      await turn.reply.sendText('I can only read text messages for now — type what you need and I will help.');
      return;
    }
    const userRef = await options.people.ensure(turn.alias, at);
    const session = await options.store.session(turn.alias);
    // A first open is the moment to say why a flight needs an identity check,
    // before the person asks for one and before a store refuses the seat.
    // A missing route, or a person with no card account yet, must not fail the message.
    let identityNote: string | undefined;
    let passkeyNote: string | undefined;
    if (session.messages.length === 0) {
      const read = await options.commerce.identity(userRef).catch(() => null);
      if (read && read.status !== 'approved') {
        const why = read.why || IDENTITY_WHY;
        if (read.verification_url) {
          await turn.reply.sendText(read.verification_url).catch((error: unknown) => {
            log(`identity link for ${turn.alias} failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          identityNote = `This is the person’s first message, and their identity check is not approved. The verification link was already sent as its own message. Before you answer anything else, explain why in these words: “${why}” Do not write a URL, and do not ask for an ID, a selfie or a document in chat.`;
        } else {
          identityNote = `This is the person’s first message, and their identity check is not approved. Before you answer anything else, explain why in these words: “${why}” There is no page to send yet; it arrives at the first checkout that needs it. Do not ask for an ID, a selfie or a document in chat.`;
        }
      }
      // A first open is also the moment to create the passkey that approves
      // every payment, before a card is saved or an order is paid.
      const passkey = await options.commerce.passkeyLink(userRef).catch(() => null);
      if (passkey && passkey.enrolled === false && typeof passkey.url === 'string' && passkey.url !== '') {
        await turn.reply.sendText(passkey.url).catch((error: unknown) => {
          log(`passkey link for ${turn.alias} failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        passkeyNote = 'This is the person’s first message, and they do not have a passkey yet. The link to create one was already sent as its own message. Tell them in one short line what it is for: it is how they approve every payment and save a card, with Face ID, fingerprint or screen lock, and there is no password. They can create it now or before their first payment. Do not write a URL.';
      }
    }
    const toolbox = createToolbox({ client: options.commerce, userRef });
    const result = await runAgent({
      model: options.model,
      system: buildSystemPrompt({
        now: new Date(at),
        name: turn.name,
        channel: turn.channel,
        ...(options.solanaEnabled === undefined ? {} : { solanaEnabled: options.solanaEnabled }),
        ...(identityNote === undefined ? {} : { identityNote }),
        ...(passkeyNote === undefined ? {} : { passkeyNote }),
      }),
      history: trimHistory(session.messages, historyLimit),
      userText: text,
      tools: toolbox.definitions,
      run: (name, args) => toolbox.run(name, args),
      deliver: async (links) => {
        // Each link is its own message, straight from the tool result, in the
        // order the result carried them.
        for (const link of links) await turn.reply.sendText(link.url);
      },
      maxSteps,
    });
    for (const chunk of splitText(result.reply)) await turn.reply.sendText(chunk);
    await options.store.saveSession(turn.alias, trimHistory([...session.messages, ...result.messages], sessionLimit), now());
  }

  function whatsappReply(message: InboundMessage): ReplyChannel {
    const whatsapp = options.whatsapp;
    return {
      sendText: async (text) => {
        if (!whatsapp) throw new Error('WhatsApp is not configured on this service');
        return whatsapp.sendText(message.from, text);
      },
      typing: async () => {
        if (!whatsapp) return;
        await whatsapp.typing(message.id);
      },
    };
  }

  function photonReply(message: PhotonInbound, purpose: 'reply' | 'fallback' = 'reply'): ReplyChannel {
    const photon = options.photon;
    if (!photon) throw new Error('Photon is not configured on this service');
    let sent = 0;
    return {
      sendText: (text) => {
        // The fallback line is its own message: it must never share an
        // idempotency key with the reply the turn was already sending.
        const idempotencyKey = `${purpose}-${message.id}-${sent}`;
        sent += 1;
        return photon.client.sendText({ spaceId: message.spaceId, senderId: message.senderId, text, idempotencyKey });
      },
      typing: async () => {
        await photon.client.typing({ spaceId: message.spaceId, senderId: message.senderId, active: true });
      },
    };
  }

  async function handleInbound(message: InboundMessage, reply?: ReplyChannel): Promise<void> {
    await handleTurn({
      id: message.id,
      alias: message.from,
      name: message.name,
      text: message.text,
      channel: 'WhatsApp',
      reply: reply ?? whatsappReply(message),
    });
  }

  async function handlePhoton(message: PhotonInbound): Promise<void> {
    await handleTurn({
      id: message.id,
      alias: photonAlias(message),
      name: message.name,
      text: message.text,
      channel: channelName(message.platform),
      reply: photonReply(message),
    });
  }

  function fail(id: string, alias: string, reply: ReplyChannel, error: unknown): void {
    log(`message ${id} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    void reply.sendText(FALLBACK_REPLY).catch(() => undefined);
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
        channels: [
          ...(options.whatsapp ? ['whatsapp'] : []),
          ...(options.photon ? ['photon'] : []),
        ],
      });
      return;
    }

    if (path === '/whatsapp/webhook' && options.whatsapp && options.verifyToken !== undefined && options.appSecret !== undefined) {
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
        const signature = headerOf(request, 'x-hub-signature-256');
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
          const reply = whatsappReply(message);
          void queue.run(message.from, () => handleInbound(message, reply)).catch((error: unknown) => fail(message.id, message.from, reply, error));
        }
        return;
      }
      response.writeHead(405, { allow: 'GET, POST' });
      response.end();
      return;
    }

    if (path === '/photon/webhook' && options.photon) {
      if (method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      const raw = await readBody(request);
      const verified = verifyPhotonSignature(
        raw,
        {
          id: headerOf(request, 'webhook-id'),
          timestamp: headerOf(request, 'webhook-timestamp'),
          signature: headerOf(request, 'webhook-signature'),
        },
        options.photon.webhookSecret,
        now(),
      );
      if (!verified) {
        sendJson(response, 400, { error: 'unauthorized', message: 'the webhook signature did not match' });
        return;
      }
      let payload: unknown = null;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(response, 400, { error: 'invalid_input', message: 'the webhook body is not JSON' });
        return;
      }
      // Photon wants its answer at once; the person's reply arrives when the
      // model and the shops are done, not as part of this response.
      sendJson(response, 200, { ok: true });
      for (const message of parsePhotonInbound(payload, headerOf(request, 'webhook-id') ?? '', now(), {
        projectId: options.photon.client.projectId,
        ...(options.photon.senderId === undefined ? {} : { senderId: options.photon.senderId }),
      })) {
        const alias = photonAlias(message);
        void queue.run(alias, () => handlePhoton(message)).catch((error: unknown) => fail(message.id, alias, photonReply(message, 'fallback'), error));
      }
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
    handlePhoton,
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
