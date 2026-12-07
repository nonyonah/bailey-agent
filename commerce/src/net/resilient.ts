/**
 * A fetch that survives a broken system resolver.
 *
 * macOS occasionally keeps serving a negative getaddrinfo answer for a host that
 * public DNS resolves fine. This resolves the name over DNS-over-HTTPS by IP, then
 * connects to that address with the real hostname for SNI and the Host header.
 */
import { request } from 'node:https';

const DOH = 'https://1.1.1.1/dns-query';

async function resolveA(hostname: string): Promise<string> {
  const url = `${DOH}?name=${encodeURIComponent(hostname)}&type=A`;
  const body = await new Promise<string>((resolve, reject) => {
    const req = request({
      host: '1.1.1.1',
      servername: 'cloudflare-dns.com',
      path: `/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      method: 'GET',
      headers: { Host: 'cloudflare-dns.com', accept: 'application/dns-json' },
      timeout: 6000,
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve(text));
    });
    req.on('timeout', () => req.destroy(new Error(`DoH timed out for ${url}`)));
    req.on('error', reject);
    req.end();
  });
  const parsed = JSON.parse(body) as { Answer?: Array<{ type: number; data: string }> };
  const address = parsed.Answer?.find((entry) => entry.type === 1)?.data;
  if (!address) throw new Error(`public DNS has no A record for ${hostname}`);
  return address;
}

const cache = new Map<string, { address: string; at: number }>();

async function addressFor(hostname: string): Promise<string> {
  const hit = cache.get(hostname);
  if (hit && Date.now() - hit.at < 300_000) return hit.address;
  const address = await resolveA(hostname);
  cache.set(hostname, { address, at: Date.now() });
  return address;
}

export async function fetchViaDoh(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const address = await addressFor(url.hostname);
  const headers = new Headers(init.headers);
  headers.set('host', url.hostname);
  const headerMap: Record<string, string> = {};
  headers.forEach((value, key) => { headerMap[key] = value; });
  const raw = init.body;
  const payload = raw instanceof URLSearchParams ? raw.toString() : raw === undefined || raw === null ? undefined : String(raw);
  if (payload !== undefined && !headers.has('content-length')) headers.set('content-length', String(Buffer.byteLength(payload)));
  return new Promise<Response>((resolve, reject) => {
    const req = request({
      host: address,
      servername: url.hostname,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? 'GET',
      headers: headerMap,
      timeout: 15_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve(new Response(body.length ? body : null, { status: res.statusCode ?? 502, headers: res.headers as HeadersInit }));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`DoH request timed out for ${url.hostname}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Normal resolution first; the DoH path only carries hosts the system refuses. */
export function resilientFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await fetchImpl(input, init);
    } catch (cause) {
      const message = String((cause as Error)?.message ?? cause);
      if (!/fetch failed|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) throw cause;
      return fetchViaDoh(input as string | URL, { ...init, body: init?.body as BodyInit | null | undefined });
    }
  }) as typeof fetch;
}
