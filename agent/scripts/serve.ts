/**
 * The agent process: the WhatsApp and Photon webhooks, the model and the
 * commerce tools.
 *
 *   node agent/scripts/serve.ts
 *
 * Env (see agent/README.md): WHATSAPP_CLOUD_* and/or PHOTON_*, COMMERCE_API_URL/KEY,
 * CLERK_SECRET_KEY, AGENT_DATABASE_URL, AI_BASE_URL/AI_API_KEY/AI_MODEL.
 */
import { CommerceClient } from '../../commerce/src/sdk/client.ts';
import { flag } from '../../commerce/src/stocks/limits.ts';
import { ChatModel } from '../src/agent/llm.ts';
import { loadAgentConfig } from '../src/config.ts';
import { ClerkPeople, People } from '../src/identity.ts';
import { PhotonClient } from '../src/photon/client.ts';
import { createAgentService } from '../src/server.ts';
import { AgentStore } from '../src/store.ts';
import { WhatsAppClient } from '../src/whatsapp/client.ts';

const config = loadAgentConfig();

const store = await AgentStore.open(config.database);
const whatsapp =
  config.whatsapp === undefined
    ? undefined
    : new WhatsAppClient({
        phoneNumberId: config.whatsapp.phoneNumberId,
        accessToken: config.whatsapp.accessToken,
        apiVersion: config.whatsapp.apiVersion,
        graphUrl: config.whatsapp.graphUrl,
      });
const photon =
  config.photon === undefined
    ? undefined
    : {
        client: new PhotonClient({
          projectId: config.photon.projectId,
          apiKey: config.photon.apiKey,
          apiBase: config.photon.apiBase,
          apiVersion: config.photon.apiVersion,
        }),
        webhookSecret: config.photon.webhookSecret,
        ...(config.photon.senderId === undefined ? {} : { senderId: config.photon.senderId }),
      };
const clerk = new ClerkPeople({ secretKey: config.clerk.secretKey, apiBase: config.clerk.apiBase });
const people = new People({ store, clerk });
const model = new ChatModel({
  baseUrl: config.llm.baseUrl,
  apiKey: config.llm.apiKey,
  model: config.llm.model,
  timeoutMs: config.llm.timeoutMs,
});
const commerce = new CommerceClient({ baseUrl: config.commerce.baseUrl, apiKey: config.commerce.apiKey, client: 'bailey' });

const service = createAgentService({
  ...(whatsapp === undefined ? {} : { whatsapp, verifyToken: config.whatsapp!.verifyToken, appSecret: config.whatsapp!.appSecret }),
  ...(photon === undefined ? {} : { photon }),
  store,
  people,
  model,
  commerce,
  solanaEnabled: flag(process.env, 'COMMERCE_SOLANA_ENABLED'),
  maxSteps: config.llm.maxSteps,
  listenHost: config.host,
  listenPort: config.port,
});

const { url } = await service.listen();
process.stdout.write(`bailey-agent listening on ${url}\n`);
if (whatsapp !== undefined) process.stdout.write(`webhook: ${url}/whatsapp/webhook\n`);
if (photon !== undefined) process.stdout.write(`webhook: ${url}/photon/webhook\n`);

const shutdown = async (): Promise<void> => {
  await service.close().catch(() => undefined);
  await store.close().catch(() => undefined);
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
