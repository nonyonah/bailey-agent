/**
 * Give one tester a shared Photon line.
 *
 *   node agent/scripts/photon-assign.ts +14155550123 [imessage|whatsapp]
 *
 * Env: PHOTON_PROJECT_ID, PHOTON_API_KEY (and PHOTON_API_BASE for a local test).
 * Photon's Free plan includes 25 shared iMessage and 25 shared WhatsApp
 * assignments per project; each person texts the assigned number first.
 */
import { PhotonClient, type PhotonPlatform } from '../src/photon/client.ts';

const [handle, platformArg] = process.argv.slice(2);
if (handle === undefined || !/^(\+\d{6,15}|[^@\s]+@[^@\s]+)$/.test(handle)) {
  process.stderr.write('usage: node agent/scripts/photon-assign.ts <E.164 phone or email> [imessage|whatsapp]\n');
  process.exit(2);
}
const platform = (platformArg ?? 'imessage') as PhotonPlatform;
if (platform !== 'imessage' && platform !== 'whatsapp') {
  process.stderr.write('platform must be imessage or whatsapp\n');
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

// One key per person and platform: rerunning the script reads the same
// assignment instead of taking a second line out of the pool.
const assignment = await client.assign(platform, handle, `assign-${platform}-${handle.toLowerCase()}`);
process.stdout.write(
  [
    `assignment: ${assignment.id}`,
    `handle: ${assignment.handle || handle}`,
    `assigned number: ${assignment.assignedPhoneNumber}`,
    `opt-in: ${assignment.optIn?.state ?? 'unknown'}`,
    '',
    `Have them text ${assignment.assignedPhoneNumber} from ${handle} on ${platform}.`,
    'Photon only routes their messages once they have texted that number from the handle above.',
    '',
  ].join('\n'),
);
