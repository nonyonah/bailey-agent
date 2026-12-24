import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatCompleter, ChatMessage, LlmTool, ModelReply } from '../src/agent/llm.ts';
import { FALLBACK_REPLY, runAgent } from '../src/agent/loop.ts';
import type { LinkRef } from '../src/agent/links.ts';
import type { ToolOutcome } from '../src/agent/tools.ts';

class ScriptedModel implements ChatCompleter {
  readonly prompts: ChatMessage[][] = [];
  readonly toolLists: LlmTool[][] = [];
  readonly #replies: Array<ModelReply | Error>;
  #at = 0;

  constructor(replies: Array<ModelReply | Error>) {
    this.#replies = replies;
  }

  async complete(input: { readonly messages: readonly ChatMessage[]; readonly tools: readonly LlmTool[] }): Promise<ModelReply> {
    this.prompts.push([...input.messages]);
    this.toolLists.push([...input.tools]);
    const next = this.#replies[this.#at] ?? new Error('the scripted model ran out of replies');
    this.#at += 1;
    if (next instanceof Error) throw next;
    return next;
  }
}

const tools: LlmTool[] = [{ type: 'function', function: { name: 'search', description: 'search', parameters: { type: 'object', properties: {} } } }];

describe('the model loop', () => {
  it('runs the tool the model asked for and answers with the words it writes next', async () => {
    const model = new ScriptedModel([
      { content: '', toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"query":"rice"}' }] },
      { content: 'Spar Enugu has 5 kg of rice for ₦9,200.', toolCalls: [] },
    ]);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const result = await runAgent({
      model,
      system: 'You are Bailey.',
      history: [],
      userText: 'how much is rice',
      tools,
      run: async (name, args) => {
        calls.push({ name, args });
        return { content: '{"items":[{"title":"Rice 5kg","price":{"amount":"9200.00","currency":"NGN"}}]}', links: [] };
      },
    });
    assert.deepEqual(calls, [{ name: 'search', args: { query: 'rice' } }]);
    assert.equal(result.reply, 'Spar Enugu has 5 kg of rice for ₦9,200.');
    assert.deepEqual(result.messages, [
      { role: 'user', content: 'how much is rice' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"query":"rice"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"items":[{"title":"Rice 5kg","price":{"amount":"9200.00","currency":"NGN"}}]}' },
      { role: 'assistant', content: 'Spar Enugu has 5 kg of rice for ₦9,200.' },
    ]);
    // The system prompt leads every call, and the second call carries the tool result.
    assert.equal(model.prompts.length, 2);
    assert.deepEqual(model.prompts[1]?.slice(0, 2), [
      { role: 'system', content: 'You are Bailey.' },
      { role: 'user', content: 'how much is rice' },
    ]);
    assert.deepEqual(model.prompts[1]?.[3], { role: 'tool', tool_call_id: 'call_1', content: '{"items":[{"title":"Rice 5kg","price":{"amount":"9200.00","currency":"NGN"}}]}' });
  });

  it('delivers a step link the moment the tool returns it, and strips a link the model retyped', async () => {
    const url = 'https://review.bailey.test/approve?order=ord_1&sig=abc';
    const delivered: Array<readonly LinkRef[]> = [];
    const order: string[] = [];
    const model = new ScriptedModel([
      { content: '', toolCalls: [{ id: 'call_buy', name: 'buy', arguments: '{"item_id":"x"}' }] },
      { content: `I sent you the approval link. Open it to approve.\n${url}`, toolCalls: [] },
    ]);
    const result = await runAgent({
      model,
      system: 'You are Bailey.',
      history: [],
      userText: 'buy it',
      tools,
      run: async (): Promise<ToolOutcome> => {
        order.push('tool');
        return { content: '{"order_id":"ord_1","link_sent":true}', links: [{ field: 'approval_url', url }] };
      },
      deliver: async (links) => {
        order.push(`deliver ${links.map((link) => link.field).join(',')}`);
        delivered.push(links);
      },
    });
    assert.deepEqual(delivered, [[{ field: 'approval_url', url }]]);
    assert.equal(result.reply, 'I sent you the approval link. Open it to approve.');
    assert.equal(result.reply.includes(url), false);
    assert.deepEqual(result.links, [{ field: 'approval_url', url }]);
    // Delivery happened between the tool result and the model reading it.
    assert.deepEqual(order, ['tool', 'deliver approval_url']);
    const toolMessage = model.prompts[1]?.find((message) => message.role === 'tool');
    assert.deepEqual(toolMessage, { role: 'tool', tool_call_id: 'call_buy', content: '{"order_id":"ord_1","link_sent":true}' });
  });

  it('hands a tool that throws back to the model as an error, not as a crash', async () => {
    const model = new ScriptedModel([
      { content: '', toolCalls: [{ id: 'call_1', name: 'search', arguments: 'not json' }] },
      { content: 'Sorry, that did not work.', toolCalls: [] },
    ]);
    const seen: Record<string, unknown>[] = [];
    const result = await runAgent({
      model,
      system: 's',
      history: [],
      userText: 'hi',
      tools,
      run: async (_name, args) => {
        seen.push(args);
        throw new Error('the commerce API is down');
      },
    });
    assert.deepEqual(seen, [{}]);
    assert.equal(result.reply, 'Sorry, that did not work.');
    const toolMessage = result.messages.find((message) => message.role === 'tool');
    assert.match(toolMessage?.role === 'tool' ? toolMessage.content : '', /commerce API is down/);
  });

  it('stops after its rounds, asks for a last word without tools, and falls back when even that fails', async () => {
    const alwaysCalls = (): ModelReply => ({ content: '', toolCalls: [{ id: 'call_x', name: 'search', arguments: '{}' }] });
    const model = new ScriptedModel([alwaysCalls(), alwaysCalls(), { content: 'I am still looking — give me a moment.', toolCalls: [] }]);
    const result = await runAgent({
      model,
      system: 's',
      history: [],
      userText: 'find me shoes',
      tools,
      maxSteps: 2,
      run: async () => ({ content: '{"items":[]}', links: [] }),
    });
    assert.equal(result.reply, 'I am still looking — give me a moment.');
    assert.deepEqual(model.toolLists[2], []);

    const broken = new ScriptedModel([alwaysCalls(), new Error('provider down')]);
    const fallback = await runAgent({
      model: broken,
      system: 's',
      history: [],
      userText: 'find me shoes',
      tools,
      maxSteps: 1,
      run: async () => ({ content: '{"items":[]}', links: [] }),
    });
    assert.equal(fallback.reply, FALLBACK_REPLY);
  });
});
