/**
 * Register this service as a Photon webhook destination.
 *
 *   node agent/scripts/photon-webhook.ts https://<agent-host>/photon/webhook [name]
 *
 * Env: PHOTON_PROJECT_ID, PHOTON_API_KEY (and PHOTON_API_BASE for a local test).
 * Photon returns the signing secret only in this answer: store it as
 * PHOTON_WEBHOOK_SECRET on the service before the first message arrives.
 */
import { PhotonClient } from '../src/photon/client.ts';

const [url, nameArg] = process.argv.slice(2);
if (url === undefined || !/^https:\/\/\S+$/.test(url)) {
  process.stderr.write('usage: node agent/scripts/photon-webhook.ts https://<agent-host>/photon/webhook [name]\n');
  process.exit(2);
}
const projectId = String(process.env.PHOTON_PROJECT_ID ?? '').trim();
const apiKey = String(process.env.PHOTON_API_KEY ?? '').trim();
if (projectId === '' || apiKey === '') {
  process.stderr.write('set PHOTON_PROJECT_ID and PHOTON_API_KEY first\n');
  process.exit(2);
}

const client = new PhotonClient({
  projectId,
  apiKey,
  ...(process.env.PHOTON_API_BASE ? { apiBase: process.env.PHOTON_API_BASE } : {}),
  ...(process.env.PHOTON_API_VERSION ? { apiVersion: process.env.PHOTON_API_VERSION } : {}),
});

const destination = await client.createWebhookDestination({
  url,
  name: nameArg?.trim() || 'bailey',
  events: ['message.received'],
  // The same URL is the same destination: a rerun does not mint a second one.
  idempotencyKey: `webhook-${url}`,
});
process.stdout.write(
  [
    `destination: ${destination.id}`,
    `url: ${destination.url}`,
    `signing secret: ${destination.signingSecret ?? '(not returned — rotate or recreate the destination)'}`,
    '',
    'Set PHOTON_WEBHOOK_SECRET to the signing secret above, then restart the agent service.',
    '',
  ].join('\n'),
);
