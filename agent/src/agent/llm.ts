/**
 * The model this service talks to, over the one API shape every provider
 * speaks: a chat completion with tools.
 *
 * The loop owns the tool calls and the API owns every price and limit, so this
 * client only has to be strict about two things: a refusal from the model
 * provider is an error with its own words, and a reply never invents content
 * the provider did not send.
 */

export interface SystemMessage {
  readonly role: 'system';
  readonly content: string;
}

export interface UserMessage {
  readonly role: 'user';
  readonly content: string;
}

export interface AssistantToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface AssistantMessage {
  readonly role: 'assistant';
  readonly content: string | null;
  readonly tool_calls?: readonly AssistantToolCall[];
}

export interface ToolMessage {
  readonly role: 'tool';
  readonly tool_call_id: string;
  readonly content: string;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface LlmTool {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ModelReply {
  readonly content: string;
  readonly toolCalls: readonly ModelToolCall[];
}

export interface ChatModelOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const row = (typeof part === 'object' && part !== null ? part : {}) as { type?: unknown; text?: unknown };
        return typeof row.text === 'string' ? row.text : '';
      })
      .join('');
  }
  return '';
}

/** What the loop needs from a model: one completion, tools or no tools. */
export interface ChatCompleter {
  complete(input: { readonly messages: readonly ChatMessage[]; readonly tools: readonly LlmTool[] }): Promise<ModelReply>;
}

export class ChatModel implements ChatCompleter {
  readonly #options: ChatModelOptions;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: ChatModelOptions, fetchImpl: typeof fetch = options.fetchImpl ?? fetch) {
    this.#options = options;
    this.#fetch = fetchImpl;
    this.#timeoutMs = options.timeoutMs ?? 90_000;
  }

  async complete(input: { readonly messages: readonly ChatMessage[]; readonly tools: readonly LlmTool[] }): Promise<ModelReply> {
    const url = `${this.#options.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const response = await this.#fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.#options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.#options.model,
        messages: input.messages,
        ...(input.tools.length === 0 ? {} : { tools: input.tools, tool_choice: 'auto' }),
      }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const raw = await response.text();
    let data: Record<string, unknown> = {};
    try {
      data = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      data = {};
    }
    if (!response.ok) {
      const error = (data.error ?? {}) as { message?: string };
      const said = typeof error.message === 'string' ? error.message : raw.slice(0, 200);
      throw new Error(`the model refused the request (${response.status}): ${said}`);
    }
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const choice = choices[0] as { message?: Record<string, unknown> } | undefined;
    const message = choice?.message ?? {};
    const toolCalls: ModelToolCall[] = [];
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const call of rawCalls) {
      const row = (typeof call === 'object' && call !== null ? call : {}) as Record<string, unknown>;
      const fn = (row.function ?? {}) as Record<string, unknown>;
      const name = typeof fn.name === 'string' ? fn.name : '';
      if (name === '') continue;
      toolCalls.push({
        id: typeof row.id === 'string' && row.id !== '' ? row.id : `call_${toolCalls.length}`,
        name,
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      });
    }
    return { content: textOf(message.content).trim(), toolCalls };
  }
}
