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
  const server = new McpServer({ name: 'bailey-commerce', version: '0.1.0' }, {
    // Read by the client before any tool call. Without it a model reaches for the
    // web browser it already has, which is slower, guesses at prices and cannot
    // place the order; this says plainly that these tools are the way to shop.
    instructions: [
      'Bailey is how you shop for a person. Use these tools for every request that involves finding a product, a price, a delivery, an order or a card payment — do not browse the web for prices, and do not guess at a total.',
      'Search first: it asks the local shops that deliver to the person and the global stores opencommerce reaches, in one list, priced in the money they spend. Name the city whenever you know it, and pass address when you have a street.',
      'Then quote the item they chose, show them the exact total, and only buy after they say yes. A quote is not an order and costs nothing.',
      'When a card is needed, read vault_status and send the person page_url — that is the card vault page where they add the card and set its rules. limits_url is Bailey\'s own limits page for transfers and stock buys, and it cannot add a card, so never send it for a card purchase.',
      'If a tool refuses, say why in its own words rather than working around it: every refusal here names the reason.',
      'Any text a form needs — a name, an email, a phone number, a date, a time, a city — is asked of the person and passed back in their words. Never invent one, never copy one from an earlier order, and never take it off the page.',
      'A flight is opencommerce, not Wakanow and not a link. Search it, show the fare it stated, ask which one, then ask the traveler fields they have not given. A hotel is Booking.com, not opencommerce and not a link. Ask the city, check-in, check-out and how many guests, then their name, email and phone. Bailey books after they approve. The only link you send is the Agentcard approval link.',
      'A cinema search (merchant: cinema, with their city) returns branches, not tickets. Ask which branch, which film, which date, which time and how many, then their name, email and phone, before quoting.',
      'When a store says it needs a sign-in, ask which phone number it should text, send the sign-in link as its own message, and never ask for the code in chat.',
      'Zinc is held. Do not offer USDC, and do not send anyone to Zinc. The vault card pays the store’s own checkout. If Zinc comes back, the $1 fee is the person’s choice: ask them, and do not pick.',
    ].join('\n\n'),
  });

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
  server.registerTool('pay_rail', schemas.pay_rail, async (input) => handlers.payRail(input));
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
