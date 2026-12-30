/**
 * One place that turns the environment into a running Bailey service.
 *
 * Nothing here has a default that could talk to the wrong system: a missing
 * channel secret, commerce key or Clerk secret stops the boot instead of
 * guessing one. A channel is on when its variables are set: WhatsApp Cloud API
 * (WHATSAPP_CLOUD_*) and/or Photon (PHOTON_*). The model endpoint and the
 * database are the only settings with a local default, because both have a
 * development answer that costs nothing.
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

export interface PhotonConfig {
  /** The Photon project the key belongs to, `pho_prj_…`. */
  readonly projectId: string;
  /** The project API key, `pho_sk_…` (or an account service key, `pho_ask_…`). */
  readonly apiKey: string;
  /** The webhook destination's `whsec_…` signing secret. */
  readonly webhookSecret: string;
  readonly apiBase: string;
  readonly apiVersion: string;
  /** Our agent user id in Photon (`receivedBy.id`): every event is pinned to it. */
  readonly senderId: string;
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
  readonly whatsapp?: WhatsAppConfig;
  readonly photon?: PhotonConfig;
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

function anySet(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some((name) => String(env[name] ?? '').trim() !== '');
}

function whatsappFromEnv(env: NodeJS.ProcessEnv): WhatsAppConfig | undefined {
  const names = ['WHATSAPP_CLOUD_PHONE_NUMBER_ID', 'WHATSAPP_CLOUD_ACCESS_TOKEN', 'WHATSAPP_CLOUD_APP_SECRET', 'WHATSAPP_CLOUD_VERIFY_TOKEN'] as const;
  if (!anySet(env, names)) return undefined;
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
  return { phoneNumberId, accessToken, appSecret, verifyToken, apiVersion, graphUrl };
}

function photonFromEnv(env: NodeJS.ProcessEnv): PhotonConfig | undefined {
  const names = ['PHOTON_PROJECT_ID', 'PHOTON_API_KEY', 'PHOTON_WEBHOOK_SECRET'] as const;
  if (!anySet(env, names)) return undefined;
  const projectId = required(env, 'PHOTON_PROJECT_ID', 8);
  if (!projectId.startsWith('pho_prj_')) {
    throw new Error('PHOTON_PROJECT_ID must be the Photon 2.0 project id (pho_prj_…)');
  }
  const apiKey = required(env, 'PHOTON_API_KEY', 20);
  if (!apiKey.startsWith('pho_sk_') && !apiKey.startsWith('pho_ask_')) {
    throw new Error('PHOTON_API_KEY must be a Photon project API key (pho_sk_…) or account service key (pho_ask_…)');
  }
  const webhookSecret = required(env, 'PHOTON_WEBHOOK_SECRET', 16);
  if (!webhookSecret.startsWith('whsec_')) {
    throw new Error('PHOTON_WEBHOOK_SECRET must be the webhook destination signing secret (whsec_…)');
  }
  const apiBase = (String(env.PHOTON_API_BASE ?? '').trim() || 'https://api.photon.codes/v1').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(apiBase)) throw new Error('PHOTON_API_BASE must be an http(s) URL');
  const apiVersion = String(env.PHOTON_API_VERSION ?? '').trim() || '2026-07-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(apiVersion)) throw new Error('PHOTON_API_VERSION must look like 2026-07-01');
  // Pinned: without our own agent user id, an event addressed to another agent
  // in the same project would be answered as this one.
  const senderId = required(env, 'PHOTON_SENDER_ID', 8);
  if (!senderId.startsWith('pho_usr_')) {
    throw new Error('PHOTON_SENDER_ID must be the agent user id in Photon (pho_usr_…)');
  }
  return { projectId, apiKey, webhookSecret, apiBase, apiVersion, senderId };
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const whatsapp = whatsappFromEnv(env);
  const photon = photonFromEnv(env);
  if (whatsapp === undefined && photon === undefined) {
    throw new Error('set WHATSAPP_CLOUD_* or PHOTON_* so the agent has a channel to talk on');
  }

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
    ...(whatsapp === undefined ? {} : { whatsapp }),
    ...(photon === undefined ? {} : { photon }),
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
