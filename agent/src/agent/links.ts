/**
 * The link policy, in code rather than in the prompt.
 *
 * A tool result can carry a page the person has to open — an approval, an
 * add-card page, a store connect page, the vault or the limits page. Those
 * links leave as their own message straight from the result, and the model
 * never sees the URL at all: in its place the result says link_sent: true, so
 * the one thing it can do is talk about the link, never retype it, shorten it
 * or invent one.
 */

export interface LinkRef {
  readonly field: string;
  readonly url: string;
}

/**
 * The fields a person opens. Product page URLs in a search result are not
 * these: they are data about the item, not a step for the person to take.
 */
export const LINK_FIELDS: ReadonlySet<string> = new Set([
  'approval_url',
  'add_card_url',
  'verification_url',
  'connect_url',
  'page_url',
  'limits_url',
  'passkey_url',
  // The store's own page, handed over when the person would rather pay there
  // themselves after their card was rejected.
  'handoff_url',
]);

export interface LinkedResult {
  readonly clean: unknown;
  readonly links: readonly LinkRef[];
}

/**
 * Walk a tool result: every step link is lifted out, and every object above it
 * — up to the result itself — is marked link_sent: true, so the model reads at
 * the top level that the link already went out. The input is not modified.
 */
export function takeLinks(value: unknown): LinkedResult {
  const links: LinkRef[] = [];
  const walk = (node: unknown): { value: unknown; lifted: boolean } => {
    if (Array.isArray(node)) {
      let lifted = false;
      const items = node.map((entry) => {
        const child = walk(entry);
        lifted = lifted || child.lifted;
        return child.value;
      });
      return { value: items, lifted };
    }
    if (node === null || typeof node !== 'object') return { value: node, lifted: false };
    let lifted = false;
    const out: Record<string, unknown> = {};
    const passkeyUrl = typeof (node as Record<string, unknown>).passkey_url === 'string'
      ? (node as Record<string, unknown>).passkey_url
      : null;
    for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
      // A passkey result names its link twice (`url` for older callers,
      // `passkey_url` for the lift): send it once and never leave it in the result.
      if (passkeyUrl !== null && key === 'url' && entry === passkeyUrl) continue;
      if (LINK_FIELDS.has(key) && typeof entry === 'string' && /^https?:\/\//i.test(entry)) {
        links.push({ field: key, url: entry });
        lifted = true;
        continue;
      }
      const child = walk(entry);
      lifted = lifted || child.lifted;
      out[key] = child.value;
    }
    if (lifted) out.link_sent = true;
    return { value: out, lifted };
  };
  return { clean: walk(value).value, links };
}

/**
 * What the model wrote, with any link it retyped removed. The link already
 * went out as its own message; leaving a second copy in the prose is how a
 * model makes a message look broken and teaches a reader to distrust the first.
 */
export function stripSentLinks(text: string, links: readonly LinkRef[]): string {
  if (links.length === 0) return text;
  let out = text;
  for (const link of links) out = out.split(link.url).join('');
  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
