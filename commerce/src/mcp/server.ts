#!/usr/bin/env node
/**
 * The MCP server. Four tools over stdio: search, quote, buy, status.
 * It sets X-Client: mcp so usage events name this surface.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { CommerceClient } from '../sdk/client.ts';
import { createToolHandlers, schemas } from './tools.ts';

export interface McpOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly deliverLink?: (link: { orderId: string; url: string }) => Promise<void> | void;
}

export function createMcpServer(options: McpOptions): McpServer {
  const client = new CommerceClient({ baseUrl: options.baseUrl, apiKey: options.apiKey, client: 'mcp' });
  const handlers = createToolHandlers({ client, deliverLink: options.deliverLink });
  const server = new McpServer({ name: 'bailey-commerce', version: '0.1.0' });

  server.registerTool('search', schemas.search, async (input) => handlers.search(input));
  server.registerTool('quote', schemas.quote, async (input) => handlers.quote(input));
  server.registerTool('buy', schemas.buy, async (input) => handlers.buy(input));
  server.registerTool('status', schemas.status, async (input) => handlers.status(input));

  return server;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.filename === process.argv[1];
if (invokedDirectly) {
  const baseUrl = process.env.COMMERCE_API_URL;
  const apiKey = process.env.COMMERCE_API_KEY;
  if (!baseUrl || !apiKey) {
    console.error('Set COMMERCE_API_URL and COMMERCE_API_KEY before starting the MCP server.');
    process.exit(2);
  }
  void serveStdio(() => createMcpServer({ baseUrl, apiKey }));
  console.error('bailey-commerce MCP server running on stdio');
}
