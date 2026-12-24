/**
 * The way out: WhatsApp's Cloud API, one message at a time.
 *
 * The API is a single endpoint behind a phone number id: text, a template, a
 * read receipt or a typing indicator all go to the same place with a bearer
 * token. Failures are thrown with Meta's own words, because its messages say
 * which field or window was wrong and a bare status code does not.
 */

export interface WhatsAppClientOptions {
  readonly phoneNumberId: string;
  readonly accessToken: string;
  readonly apiVersion: string;
  readonly graphUrl: string;
  readonly fetchImpl?: typeof fetch;
}

export interface TemplateMessage {
  readonly name: string;
  readonly language: string;
  readonly components?: readonly unknown[];
}

/** Cloud API text messages carry at most this many characters. */
export const TEXT_LIMIT = 4096;

/** One text message into pieces WhatsApp will accept, split where a reader expects a break. */
export function splitText(text: string, limit: number = TEXT_LIMIT): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  if (trimmed.length <= limit) return [trimmed];
  const parts: string[] = [];
  let rest = trimmed;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const at = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
    const cut = at > limit * 0.5 ? at + (window.startsWith('. ', at) ? 1 : 0) : limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') parts.push(rest);
  return parts.filter((part) => part !== '');
}

export class WhatsAppClient {
  readonly #options: WhatsAppClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: WhatsAppClientOptions, fetchImpl: typeof fetch = options.fetchImpl ?? fetch) {
    this.#options = options;
    this.#fetch = fetchImpl;
  }

  get #messagesUrl(): string {
    const base = this.#options.graphUrl.replace(/\/$/, '');
    return `${base}/${this.#options.apiVersion}/${this.#options.phoneNumberId}/messages`;
  }

  async #post(payload: Record<string, unknown>): Promise<string | null> {
    const response = await this.#fetch(this.#messagesUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.#options.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
    });
    const text = await response.text();
    let data: Record<string, unknown> = {};
    try {
      data = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      data = {};
    }
    if (!response.ok) {
      const error = (data.error ?? {}) as { message?: string; code?: number };
      const said = typeof error.message === 'string' ? error.message : text.slice(0, 200);
      throw new Error(`WhatsApp refused the message (${response.status}${error.code === undefined ? '' : ` ${error.code}`}): ${said}`);
    }
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const first = messages[0] as { id?: unknown } | undefined;
    return typeof first?.id === 'string' ? first.id : null;
  }

  /** A plain text message. Returns the message id WhatsApp assigned, when it names one. */
  async sendText(to: string, body: string): Promise<string | null> {
    return this.#post({
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body },
    });
  }

  /** A message template, for anything that has to reach a person after 24 hours of quiet. */
  async sendTemplate(to: string, template: TemplateMessage): Promise<string | null> {
    return this.#post({
      to,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        ...(template.components === undefined ? {} : { components: template.components }),
      },
    });
  }

  /** Mark their message read, without a typing indicator. */
  async markRead(messageId: string): Promise<void> {
    await this.#post({ status: 'read', message_id: messageId });
  }

  /** Mark it read and show the typing bubble for the seconds the answer is being written. */
  async typing(messageId: string): Promise<void> {
    await this.#post({ status: 'read', message_id: messageId, typing_indicator: { type: 'text' } });
  }
}
