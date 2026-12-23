/**
 * The commerce tools, as this service gives them to a model.
 *
 * The list comes from the MCP door itself — the same names, the same
 * descriptions, the same zod schemas — so WhatsApp cannot offer a tool the
 * other doors do not, or miss one they do. Two things differ on purpose: the
 * person is bound from the chat (no user_ref ever comes from the model), and
 * every step link a result carries is lifted out before the model reads it.
 */
import * as z from 'zod/v4';
import { MCP_TOOLS } from '../../../commerce/src/mcp/server.ts';
import { createToolHandlers, type ToolResult } from '../../../commerce/src/mcp/tools.ts';
import type { CommerceClient } from '../../../commerce/src/sdk/client.ts';
import type { LlmTool } from './llm.ts';
import { takeLinks, type LinkRef } from './links.ts';

export interface ToolOutcome {
  /** What the model reads: the tool's own JSON, with the links lifted out. */
  readonly content: string;
  readonly links: readonly LinkRef[];
}

export interface Toolbox {
  readonly definitions: readonly LlmTool[];
  run(name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
}

/** The JSON schema of one tool, with the caller's own reference removed. */
function parametersOf(inputSchema: z.ZodType): Record<string, unknown> {
  const schema = z.toJSONSchema(inputSchema) as unknown as Record<string, unknown>;
  delete schema.$schema;
  const properties = schema.properties as Record<string, unknown> | undefined;
  if (properties !== undefined && 'user_ref' in properties) {
    delete properties.user_ref;
    if (Array.isArray(schema.required)) {
      schema.required = (schema.required as string[]).filter((name) => name !== 'user_ref');
    }
  }
  return schema;
}

/** The door's tools in the shape an OpenAI-compatible chat API takes. */
export function toolDefinitions(): LlmTool[] {
  return MCP_TOOLS.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.schema.description,
      parameters: parametersOf(tool.schema.inputSchema as z.ZodType),
    },
  }));
}

export function createToolbox(options: { readonly client: CommerceClient; readonly userRef: string }): Toolbox {
  const handlers = createToolHandlers({ client: options.client, defaultUserRef: options.userRef });
  const definitions = toolDefinitions();
  return {
    definitions,
    async run(name, args) {
      const route = MCP_TOOLS.find((tool) => tool.name === name);
      if (route === undefined) {
        return { content: JSON.stringify({ error: 'invalid_input', message: `there is no tool named ${name}` }), links: [] };
      }
      // The person is whoever is talking on WhatsApp. A model that passes a
      // user_ref anyway must not be able to file a buy under someone else.
      const { user_ref: _unused, ...input } = args;
      const parsed = (route.schema.inputSchema as z.ZodType).safeParse(input);
      if (!parsed.success) {
        return {
          content: JSON.stringify({
            error: 'invalid_input',
            message: 'the arguments did not match this tool: fix them and call it again',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          }),
          links: [],
        };
      }
      const handler = handlers[route.handler] as (value: unknown) => Promise<ToolResult>;
      let result: ToolResult;
      try {
        result = await handler(parsed.data);
      } catch (error) {
        return {
          content: JSON.stringify({ error: 'internal', message: error instanceof Error ? error.message : 'the tool failed' }),
          links: [],
        };
      }
      const text = result.content.map((part) => part.text).join('\n');
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
      const { clean, links } = takeLinks(payload);
      return { content: JSON.stringify(clean), links };
    },
  };
}
