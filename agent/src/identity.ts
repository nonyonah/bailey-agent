/**
 * Who is talking.
 *
 * The account is a Clerk user: its id is the `user_ref` every commerce record
 * is filed under — the vault, limits, repeat grants, the stock wallet. A
 * WhatsApp number or a Photon handle is an alias on an account, never an
 * account of its own: if a Clerk user already has this phone number, the
 * number is linked to that person; otherwise one is minted for it. The link
 * is kept here so the second message never asks Clerk again.
 */
import type { AgentStore } from './store.ts';

export interface ClerkPeopleOptions {
  readonly secretKey: string;
  /** https://api.clerk.com/v1 in a deployment; a local server in tests. */
  readonly apiBase: string;
  readonly fetchImpl?: typeof fetch;
}

interface ClerkUser {
  readonly id: string;
}

function usersFrom(data: unknown): ClerkUser[] {
  const list = Array.isArray(data)
    ? data
    : typeof data === 'object' && data !== null && Array.isArray((data as { data?: unknown }).data)
      ? ((data as { data: unknown[] }).data)
      : [];
  return list.flatMap((entry) => {
    const id = typeof (entry as { id?: unknown })?.id === 'string' ? ((entry as { id: string }).id) : '';
    return id === '' ? [] : [{ id }];
  });
}

export class ClerkPeople {
  readonly #options: ClerkPeopleOptions;
  readonly #fetch: typeof fetch;

  constructor(options: ClerkPeopleOptions, fetchImpl: typeof fetch = options.fetchImpl ?? fetch) {
    this.#options = options;
    this.#fetch = fetchImpl;
  }

  async #call(path: string, init: RequestInit = {}): Promise<{ status: number; data: unknown }> {
    const response = await this.#fetch(`${this.#options.apiBase.replace(/\/$/, '')}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.#options.secretKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text === '' ? null : (JSON.parse(text) as unknown);
    } catch {
      data = null;
    }
    return { status: response.status, data };
  }

  #error(said: string, result: { status: number; data: unknown }): Error {
    const data = (typeof result.data === 'object' && result.data !== null ? result.data : {}) as {
      errors?: Array<{ message?: string; long_message?: string }>;
    };
    const first = Array.isArray(data.errors) ? data.errors[0] : undefined;
    const message = first?.long_message ?? first?.message ?? said;
    return new Error(`Clerk refused the request (${result.status}): ${message}`);
  }

  async #find(query: string): Promise<string | null> {
    const found = await this.#call(`/users?${query}&limit=1`);
    if (found.status >= 400) throw this.#error('could not look the person up', found);
    return usersFrom(found.data)[0]?.id ?? null;
  }

  /**
   * The Clerk user for this alias: the one already carrying it, or a new one
   * minted with it. A WhatsApp number is digits only and keeps its old shape
   * (`external_id = wa:<wa_id>`, phone `+<wa_id>`); any other channel's alias
   * (for example `photon:imessage:+14155550123`) is its own external id, and
   * carries a phone number only when the handle already is one.
   */
  async findOrCreate(alias: string): Promise<string> {
    const digits = /^\d{6,15}$/.test(alias);
    const externalId = digits ? `wa:${alias}` : alias;
    // A Photon alias carries its handle after the platform: `photon:imessage:+1415…`.
    const handle = alias.startsWith('photon:') ? alias.split(':').slice(2).join(':') : alias;
    const phone = digits ? `+${alias}` : /^\+\d{6,15}$/.test(handle) ? handle : null;
    const byExternal = await this.#find(`external_id=${encodeURIComponent(externalId)}`);
    if (byExternal !== null) return byExternal;
    if (phone !== null) {
      const byPhone = await this.#find(`phone_number=${encodeURIComponent(phone)}`);
      if (byPhone !== null) return byPhone;
    }
    const created = await this.#call('/users', {
      method: 'POST',
      body: JSON.stringify({ external_id: externalId, ...(phone === null ? {} : { phone_number: [phone] }) }),
    });
    if (created.status < 400) {
      const id = usersFrom([created.data])[0]?.id ?? null;
      if (id !== null) return id;
      throw this.#error('Clerk did not return the user it created', created);
    }
    // Two deliveries of the same first message can race here; the second one
    // finds what the first created instead of failing the person's question.
    const again =
      (await this.#find(`external_id=${encodeURIComponent(externalId)}`)) ??
      (phone === null ? null : await this.#find(`phone_number=${encodeURIComponent(phone)}`));
    if (again !== null) return again;
    throw this.#error('could not create the person', created);
  }
}

/** The alias table first, Clerk only when the number has never written before. */
export class People {
  readonly #store: AgentStore;
  readonly #clerk: ClerkPeople;

  constructor(options: { readonly store: AgentStore; readonly clerk: ClerkPeople }) {
    this.#store = options.store;
    this.#clerk = options.clerk;
  }

  async ensure(alias: string, at: number): Promise<string> {
    const known = await this.#store.identity(alias);
    if (known !== null) return known;
    const userRef = await this.#clerk.findOrCreate(alias);
    return this.#store.linkIdentity(alias, userRef, at);
  }
}
