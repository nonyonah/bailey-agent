/**
 * One place that turns the environment into a running WhatsApp service.
 *
 * Nothing here has a default that could talk to the wrong system: a missing
 * WhatsApp secret, commerce key or Clerk secret stops the boot instead of
 * guessing one. The model endpoint and the database are the only settings with
 * a local default, because both have a development answer that costs nothing.
 */

export interface WhatsAppConfig {
  /** The Cloud API number messages come from. It is digits, not a phone number. */
  readonly phoneNumberId: string;
  readonly accessToken: string;
  /** The Meta app secret the X-Hub-Signature-256 header is checked against. */
  readonly appSecret: string;
  /** What Meta echoes back when the webhook is subscribed. */
  readonly verifyToken: string;
  readonly apiVersion: string;
  readonly graphUrl: string;
}

export interface LlmConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  /** How many tool rounds one person's message may take before the loop stops. */
  readonly maxSteps: number;
  readonly timeoutMs: number;
}

export interface ClerkConfig {
  readonly secretKey: string;
  readonly apiBase: string;
}

export interface AgentConfig {
  readonly host: string;
  readonly port: number;
  /** Where this service is reachable, for the /a/{token} redirect and template buttons. */
  readonly publicUrl: string;
  readonly whatsapp: WhatsAppConfig;
  readonly commerce: { readonly baseUrl: string; readonly apiKey: string };
  readonly clerk: ClerkConfig;
  /** A postgres:// URL, or a local path for PGlite in development. */
  readonly database: string;
  readonly llm: LlmConfig;
}

function required(env: NodeJS.ProcessEnv, name: string, minLength: number): string {
  const value = String(env[name] ?? '').trim();
  if (value.length < minLength) {
    throw new Error(`${name} is required and must be at least ${minLength} characters`);
  }
  return value;
}

function optionalNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = String(env[name] ?? '').trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return Math.trunc(value);
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const phoneNumberId = required(env, 'WHATSAPP_CLOUD_PHONE_NUMBER_ID', 5);
  if (!/^\d+$/.test(phoneNumberId)) {
    throw new Error('WHATSAPP_CLOUD_PHONE_NUMBER_ID must be the number id digits Meta shows');
  }
  const appSecret = required(env, 'WHATSAPP_CLOUD_APP_SECRET', 8);
  const accessToken = required(env, 'WHATSAPP_CLOUD_ACCESS_TOKEN', 10);
  const verifyToken = required(env, 'WHATSAPP_CLOUD_VERIFY_TOKEN', 8);
  const apiVersion = String(env.WHATSAPP_CLOUD_API_VERSION ?? '').trim() || 'v22.0';
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new Error('WHATSAPP_CLOUD_API_VERSION must look like v22.0');
  }
  const graphUrl = String(env.WHATSAPP_CLOUD_GRAPH_URL ?? '').trim().replace(/\/$/, '') || 'https://graph.facebook.com';

  const commerceBase = required(env, 'COMMERCE_API_URL', 8).replace(/\/$/, '');
  if (!/^https?:\/\//.test(commerceBase)) throw new Error('COMMERCE_API_URL must be an http(s) URL');
  const commerceKey = required(env, 'COMMERCE_API_KEY', 20);

  const clerkSecret = required(env, 'CLERK_SECRET_KEY', 20);
  const clerkBase = (String(env.CLERK_API_BASE ?? '').trim() || 'https://api.clerk.com/v1').replace(/\/$/, '');

  const llmBase = (String(env.AI_BASE_URL ?? '').trim() || 'http://127.0.0.1:9').replace(/\/$/, '');
  const llmKey = String(env.AI_API_KEY ?? '').trim();
  const llmModel = String(env.AI_MODEL ?? '').trim();
  if (llmKey === '' || llmModel === '') {
    throw new Error('AI_API_KEY and AI_MODEL are required: the agent has no model without them');
  }

  const host = String(env.AGENT_HOST ?? '').trim() || '127.0.0.1';
  const port = optionalNumber(env, 'AGENT_PORT', 8080);
  const publicUrl = String(env.AGENT_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
  if (publicUrl !== '' && !/^https:\/\/\S+$/.test(publicUrl)) {
    throw new Error('AGENT_PUBLIC_URL must be an https URL a person can open');
  }
  const database = String(env.AGENT_DATABASE_URL ?? '').trim() || '.bailey-agent/agent.db';

  return {
    host,
    port,
    publicUrl,
    whatsapp: { phoneNumberId, accessToken, appSecret, verifyToken, apiVersion, graphUrl },
    commerce: { baseUrl: commerceBase, apiKey: commerceKey },
    clerk: { secretKey: clerkSecret, apiBase: clerkBase },
    database,
    llm: {
      baseUrl: llmBase,
      apiKey: llmKey,
      model: llmModel,
      maxSteps: optionalNumber(env, 'AGENT_MAX_STEPS', 8),
      timeoutMs: optionalNumber(env, 'AGENT_MODEL_TIMEOUT_MS', 90_000),
    },
  };
}
