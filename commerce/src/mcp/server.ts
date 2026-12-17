#!/usr/bin/env node
/**
 * The MCP server over stdio: shopping tools and tokenized-stock DCA.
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
  /** Set when the call is already attributed to a signed-in person, as over HTTP. */
  readonly defaultUserRef?: string;
  /** Which surface these calls are counted as, for usage. */
  readonly client?: 'mcp' | 'bailey';
}

export function createMcpServer(options: McpOptions): McpServer {
  const client = new CommerceClient({ baseUrl: options.baseUrl, apiKey: options.apiKey, client: options.client ?? 'mcp' });
  const handlers = createToolHandlers({
    client,
    ...(options.deliverLink ? { deliverLink: options.deliverLink } : {}),
    ...(options.defaultUserRef ? { defaultUserRef: options.defaultUserRef } : {}),
  });
  const server = new McpServer({ name: 'bailey-commerce', version: '0.1.0' });

  server.registerTool('search', schemas.search, async (input) => handlers.search(input));
  server.registerTool('store_connect', schemas.store_connect, async (input) => handlers.storeConnect(input));
  server.registerTool('quote', schemas.quote, async (input) => handlers.quote(input));
  server.registerTool('buy', schemas.buy, async (input) => handlers.buy(input));
  server.registerTool('status', schemas.status, async (input) => handlers.status(input));
  server.registerTool('store_resolve', schemas.store_resolve, async (input) => handlers.storeResolve(input));
  server.registerTool('store_quote', schemas.store_quote, async (input) => handlers.storeQuote(input));
  server.registerTool('store_buy', schemas.store_buy, async (input) => handlers.storeBuy(input));
  server.registerTool('store_checkout', schemas.store_checkout, async (input) => handlers.storeCheckout(input));
  server.registerTool('store_shipping', schemas.store_shipping, async (input) => handlers.storeShipping(input));
  server.registerTool('place_transfer', schemas.place_transfer, async (input) => handlers.placeTransfer(input));
  server.registerTool('cancel_order', schemas.cancel_order, async (input) => handlers.cancelOrder(input));
  server.registerTool('pay_with_vault', schemas.pay_with_vault, async (input) => handlers.payWithVault(input));
  server.registerTool('observe_order', schemas.observe_order, async (input) => handlers.observeOrder(input));
  server.registerTool('list_stocks', schemas.list_stocks, async (input) => handlers.listStocks(input));
  server.registerTool('buy_stock', schemas.buy_stock, async (input) => handlers.buyStock(input));
  server.registerTool('create_dca_plan', schemas.create_dca_plan, async (input) => handlers.createPlan(input));
  server.registerTool('list_dca_plans', schemas.list_dca_plans, async (input) => handlers.plans(input));
  server.registerTool('cancel_dca_plan', schemas.cancel_dca_plan, async (input) => handlers.cancelPlan(input));
  server.registerTool('stock_portfolio', schemas.stock_portfolio, async (input) => handlers.stockPortfolio(input));
  server.registerTool('stock_activity', schemas.stock_activity, async (input) => handlers.activity(input));
  server.registerTool('passkey_link', schemas.passkey_link, async (input) => handlers.passkeyLink(input));
  server.registerTool('vault_link', schemas.vault_link, async (input) => handlers.vaultLink(input));
  server.registerTool('vault_status', schemas.vault_status, async (input) => handlers.vaultStatus(input));
  server.registerTool('stock_wallets', schemas.stock_wallets, async (input) => handlers.stockWallets(input));
  server.registerTool('stock_balance', schemas.stock_balance, async (input) => handlers.stockBalance(input));
  server.registerTool('stock_send', schemas.stock_send, async (input) => handlers.stockSend(input));
  server.registerTool('stock_limits', schemas.stock_limits, async (input) => handlers.stockLimits(input));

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
