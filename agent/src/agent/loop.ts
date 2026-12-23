/**
 * One person's message, through the model and the commerce tools, to an answer.
 *
 * The loop is deliberately plain: the model asks for tools, each call is run,
 * its links go out as their own messages the moment the result arrives, and the
 * model reads the result with the links already gone. It stops when the model
 * writes words instead of calling a tool, or when it has used its rounds —
 * then one last call without tools asks it to say where things stand.
 */
import type { ChatCompleter, ChatMessage, LlmTool } from './llm.ts';
import { stripSentLinks, type LinkRef } from './links.ts';
import type { ToolOutcome } from './tools.ts';

export interface AgentRunInput {
  readonly model: ChatCompleter;
  readonly system: string;
  /** Earlier turns, oldest first. The system prompt is not part of it. */
  readonly history: readonly ChatMessage[];
  readonly userText: string;
  readonly tools: readonly LlmTool[];
  readonly run: (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>;
  /** Sends the step links a tool just produced, before the model reads the result. */
  readonly deliver?: (links: readonly LinkRef[]) => Promise<void> | void;
  readonly maxSteps?: number;
}

export interface AgentRunResult {
  readonly reply: string;
  /** The new turns, starting with the person's message, to append to the history. */
  readonly messages: readonly ChatMessage[];
  readonly links: readonly LinkRef[];
}

export const FALLBACK_REPLY = 'Sorry, I could not finish that just now. Nothing was ordered or charged. Ask me again in a moment.';

function argumentsOf(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw === '' ? '{}' : raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A model can send broken JSON; the tool then answers "invalid_input" or its
    // own validation message, which is a better correction than a silent retry.
  }
  return {};
}

export async function runAgent(input: AgentRunInput): Promise<AgentRunResult> {
  const maxSteps = input.maxSteps ?? 8;
  const added: ChatMessage[] = [{ role: 'user', content: input.userText }];
  const links: LinkRef[] = [];
  const prompt = (): readonly ChatMessage[] => [{ role: 'system', content: input.system }, ...input.history, ...added];

  for (let step = 0; step < maxSteps; step += 1) {
    const reply = await input.model.complete({ messages: prompt(), tools: input.tools });
    if (reply.toolCalls.length === 0) {
      const text = stripSentLinks(reply.content, links);
      added.push({ role: 'assistant', content: text });
      return { reply: text, messages: added, links };
    }
    added.push({
      role: 'assistant',
      content: reply.content === '' ? null : reply.content,
      tool_calls: reply.toolCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    });
    for (const call of reply.toolCalls) {
      let outcome: ToolOutcome;
      try {
        outcome = await input.run(call.name, argumentsOf(call.arguments));
      } catch (error) {
        outcome = {
          content: JSON.stringify({ error: 'internal', message: error instanceof Error ? error.message : 'the tool failed' }),
          links: [],
        };
      }
      if (outcome.links.length > 0) {
        links.push(...outcome.links);
        await input.deliver?.(outcome.links);
      }
      added.push({ role: 'tool', tool_call_id: call.id, content: outcome.content });
    }
  }

  let reply = FALLBACK_REPLY;
  try {
    const last = await input.model.complete({ messages: prompt(), tools: [] });
    const text = stripSentLinks(last.content, links);
    if (text !== '') reply = text;
  } catch {
    // The fallback line is what the person gets when even the last word fails.
  }
  added.push({ role: 'assistant', content: reply });
  return { reply, messages: added, links };
}
