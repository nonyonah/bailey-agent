/**
 * What we publish about ourselves so a UCP store will talk to us.
 *
 * A storefront that speaks UCP fetches the agent's profile before it accepts a
 * call, and answers `profile_unreachable` if it cannot. So this is part of the
 * protocol, not a vanity page: the document says which version we speak and
 * which capabilities we consume, and nothing else. It carries no key, no
 * identity and no endpoint of ours to call back.
 */
import { UCP_VERSION } from './client.ts';

/** The capabilities this client actually uses, and will not claim beyond. */
const CONSUMED = [
  'dev.ucp.shopping.catalog.search',
  'dev.ucp.shopping.catalog.lookup',
  'dev.ucp.shopping.cart',
  'dev.ucp.shopping.checkout',
  'dev.ucp.shopping.order',
] as const;

const SHOPPING_SPEC = `https://ucp.dev/${UCP_VERSION}/specification/overview`;
const SHOPPING_SCHEMA = `https://ucp.dev/${UCP_VERSION}/services/shopping/mcp.openrpc.json`;

export const AGENT_PROFILE_PATH = '/.well-known/agent.json';

export interface AgentProfileOptions {
  /** The version we speak. Pinned, so a change is a decision rather than a drift. */
  readonly version?: string;
}

/**
 * The document a store fetches. Every capability is declared at the one version
 * in this release, which is the intersection a store matches on.
 */
export function agentProfile(options: AgentProfileOptions = {}): Record<string, unknown> {
  const version = options.version ?? UCP_VERSION;
  return {
    ucp: {
      version,
      services: {
        'dev.ucp.shopping': [
          {
            version,
            spec: SHOPPING_SPEC,
            transport: 'mcp',
            schema: SHOPPING_SCHEMA,
          },
        ],
      },
      capabilities: Object.fromEntries(CONSUMED.map((name) => [name, [{ version }]])),
      payment_handlers: {},
    },
  };
}
