/**
 * MCP tools for search, quote, buy and status. Buy returns the approval link and
 * expects the calling agent to hand it to the person: an MCP tool cannot approve.
 */
import * as z from 'zod/v4';
import type { CommerceClient } from '../sdk/client.ts';

export const deliverySchema = z
  .object({
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    address: z
      .object({
        name: z.string().min(1).max(120),
        phone: z.string().regex(/^\+234\d{10}$/),
        street: z.string().min(1).max(200),
        city: z.string().min(1).max(80),
        state: z.string().min(1).max(80),
      })
      .optional(),
  })
  .refine((value) => value.address !== undefined || (value.latitude !== undefined && value.longitude !== undefined), {
    message: 'pass coordinates or an address',
  });

export type DeliveryInput = z.infer<typeof deliverySchema>;

export function toDelivery(input: DeliveryInput) {
  if (input.address) return { type: 'address' as const, address: input.address };
  return { type: 'coordinates' as const, latitude: input.latitude as number, longitude: input.longitude as number };
}

export const schemas = {
  search: {
    description: 'Search an allowlisted Nigerian merchant for products. Returns exact prices read from the page.',
    inputSchema: z.object({
      query: z.string().min(1).max(200),
      category: z.string().max(80).optional(),
      limit: z.number().int().min(1).max(20).optional(),
      user_ref: z.string().min(1).max(200).optional().describe('Your own reference for this person; we store only a salted hash.'),
    }),
  },
  quote: {
    description:
      'Get an exact quote for one item, including its page-stated delivery and total. Quotes are never cached and expire in about 90 seconds.',
    inputSchema: z.object({
      item_id: z.string().min(1),
      delivery: deliverySchema,
      quantity: z.number().int().min(1).max(10).optional(),
      mode: z.enum(['handoff', 'browser']).optional(),
    }),
  },
  buy: {
    description:
      'Start one purchase and return an approval link. A person must open the link and approve with their passkey before anything is paid. Send the link only to the person it is for; never approve from chat.',
    inputSchema: z.object({
      item_id: z.string().min(1),
      delivery: deliverySchema,
      user_ref: z.string().min(1).max(200),
      max_spend: z.object({ amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/), currency: z.enum(['NGN', 'USDC', 'USD']) }),
      idempotency_key: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/),
      quantity: z.number().int().min(1).max(10).optional(),
      mode: z.enum(['handoff', 'browser']).optional(),
    }),
  },
  status: {
    description: 'Read one order’s status. Status is quoted, awaiting_user, paid, placed, shipped, failed or cancelled.',
    inputSchema: z.object({ order_id: z.string().min(1) }),
  },
} as const;

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : 'commerce tool failed';
  const code = (error as { code?: string }).code ?? 'internal';
  return { content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }], isError: true };
}

export function createToolHandlers(options: {
  client: CommerceClient;
  /** Optional: also deliver the approval link through the host's own channel. */
  deliverLink?: (link: { orderId: string; url: string }) => Promise<void> | void;
}) {
  return {
    async search(input: { query: string; category?: string; limit?: number; user_ref?: string }): Promise<ToolResult> {
      try {
        return ok(await options.client.search(input.query, { category: input.category, limit: input.limit, userRef: input.user_ref }));
      } catch (error) {
        return fail(error);
      }
    },

    async quote(input: { item_id: string; delivery: DeliveryInput; quantity?: number; mode?: 'handoff' | 'browser' }): Promise<ToolResult> {
      try {
        return ok(await options.client.quote(input.item_id, toDelivery(input.delivery), { quantity: input.quantity, mode: input.mode }));
      } catch (error) {
        return fail(error);
      }
    },

    async buy(input: {
      item_id: string;
      delivery: DeliveryInput;
      user_ref: string;
      max_spend: { amount: string; currency: 'NGN' | 'USDC' | 'USD' };
      idempotency_key: string;
      quantity?: number;
      mode?: 'handoff' | 'browser';
    }): Promise<ToolResult> {
      try {
        const quote = await options.client.quote(input.item_id, toDelivery(input.delivery), {
          quantity: input.quantity,
          mode: input.mode,
          userRef: input.user_ref,
        });
        const order = await options.client.createOrder({
          quoteId: quote.quote_id,
          mode: input.mode ?? 'handoff',
          idempotencyKey: input.idempotency_key,
          maxSpend: input.max_spend,
          userRef: input.user_ref,
        });
        if (!order.approval_url) throw new Error('the API did not return an approval link');
        await options.deliverLink?.({ orderId: order.order_id, url: order.approval_url });
        return ok({
          ...order,
          next_step:
            'Send this approval link to the person it is for and wait. The purchase is not paid until they approve with their passkey and complete the merchant checkout. Do not approve or pay from the agent.',
        });
      } catch (error) {
        return fail(error);
      }
    },

    async status(input: { order_id: string }): Promise<ToolResult> {
      try {
        return ok(await options.client.order(input.order_id));
      } catch (error) {
        return fail(error);
      }
    },
  };
}
