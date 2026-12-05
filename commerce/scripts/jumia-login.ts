/**
 * The person's half of the login handoff.
 *
 * Jumia gates checkout behind a signed-in session we are not allowed to create on
 * anyone's behalf. This opens a visible browser on the machine the person is
 * sitting at, lets them sign in (including whatever verification Jumia asks for),
 * and writes the resulting Playwright storage state to a private file. The file is
 * then linked to the account with one API call; the adapter resumes it on the next
 * browser run. No password, PIN or one-time code ever reaches this script or us.
 *
 *   node scripts/jumia-login.ts
 *   node scripts/jumia-login.ts --upload --user-ref photo:+2348000000000
 *   node scripts/jumia-login.ts --out ~/private/jumia-state.json
 *
 * `--upload` needs BAILEY_COMMERCE_API_URL and BAILEY_COMMERCE_API_KEY.
 */
import { chromium } from 'playwright';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const LOGIN = 'https://www.jumia.com.ng/customer/account/login/?return=%2Fcustomer%2Faccount%2F';

function parse(argv: string[]) {
  const options = {
    out: path.join(process.cwd(), 'local', 'jumia-state.json'),
    upload: false,
    userRef: '',
    ttl: 1_800,
    timeout: 300_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--out') options.out = argv[index + 1] ?? options.out;
    if (flag === '--upload') options.upload = true;
    if (flag === '--user-ref') options.userRef = argv[index + 1] ?? '';
    if (flag === '--ttl') options.ttl = Number(argv[index + 1] ?? options.ttl);
    if (flag === '--timeout') options.timeout = Number(argv[index + 1] ?? options.timeout);
  }
  return options;
}

async function main() {
  const options = parse(process.argv.slice(2));
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ locale: 'en-NG', timezoneId: 'Africa/Lagos' });
  const page = await context.newPage();
  const result: Record<string, unknown> = { merchant: 'jumia', login_url: LOGIN, uploaded: false };

  try {
    await page.goto(LOGIN, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const deadline = Date.now() + options.timeout;
    // Signing in takes the person away from the login path; the session cookie is
    // what the adapter resumes, so wait for the page, not for a guessed field.
    while (Date.now() < deadline) {
      const landing = new URL(page.url());
      if (!/\/customer\/account\/login/.test(landing.pathname)) break;
      await page.waitForTimeout(1_000);
    }
    const landing = new URL(page.url());
    if (/\/customer\/account\/login/.test(landing.pathname)) {
      result.error = 'the person did not finish signing in before the timeout';
      result.landing = `${landing.origin}${landing.pathname}`;
      return result;
    }

    const state = await context.storageState();
    await mkdir(path.dirname(options.out), { recursive: true, mode: 0o700 });
    await writeFile(options.out, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await chmod(options.out, 0o600);
    result.state_file = options.out;
    result.cookies = state.cookies.length;
    result.signed_in_at = new Date().toISOString();

    if (options.upload) {
      const base = process.env.BAILEY_COMMERCE_API_URL ?? '';
      const key = process.env.BAILEY_COMMERCE_API_KEY ?? '';
      if (!base || !key) throw new Error('BAILEY_COMMERCE_API_URL and BAILEY_COMMERCE_API_KEY are required for --upload');
      const response = await fetch(`${base.replace(/\/$/, '')}/v1/sessions/jumia`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-client': 'bailey' },
        body: JSON.stringify({
          storage_state: state,
          ttl_seconds: options.ttl,
          ...(options.userRef ? { user_ref: options.userRef } : {}),
        }),
      });
      const linked = (await response.json()) as Record<string, unknown>;
      if (!response.ok) {
        result.error = `the API refused the session (${response.status})`;
        result.detail = linked;
        return result;
      }
      result.uploaded = true;
      result.expires_at = linked.expires_at;
    }
    return result;
  } catch (error) {
    result.error = error instanceof Error ? error.message.split('\n')[0] ?? '' : 'login failed';
    return result;
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    console.log(JSON.stringify(result, null, 2));
  }
}

await main();
