/**
 * Who is talking.
 *
 * The account is a Clerk user: its id is the `user_ref` every commerce record
 * is filed under — the vault, limits, repeat grants, the stock wallet. A
 * WhatsApp number is an alias on an account, never an account of its own: if a
 * Clerk user already has this phone number, the number is linked to that
 * person; otherwise one is minted for it. The link is kept here so the second
 * message never asks Clerk again.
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
   * The Clerk user for this WhatsApp number: the one already carrying it as an
   * alias, or a new one minted with the number and `external_id = wa:<wa_id>`.
   */
  async findOrCreate(waId: string): Promise<string> {
    const externalId = `wa:${waId}`;
    const phone = `+${waId}`;
    const byExternal = await this.#find(`external_id=${encodeURIComponent(externalId)}`);
    if (byExternal !== null) return byExternal;
    const byPhone = await this.#find(`phone_number=${encodeURIComponent(phone)}`);
    if (byPhone !== null) return byPhone;
    const created = await this.#call('/users', {
      method: 'POST',
      body: JSON.stringify({ external_id: externalId, phone_number: [phone] }),
    });
    if (created.status < 400) {
      const id = usersFrom([created.data])[0]?.id ?? null;
      if (id !== null) return id;
      throw this.#error('Clerk did not return the user it created', created);
    }
    // Two deliveries of the same first message can race here; the second one
    // finds what the first created instead of failing the person's question.
    const again = (await this.#find(`external_id=${encodeURIComponent(externalId)}`)) ?? (await this.#find(`phone_number=${encodeURIComponent(phone)}`));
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

  async ensure(waId: string, at: number): Promise<string> {
    const known = await this.#store.identity(waId);
    if (known !== null) return known;
    const userRef = await this.#clerk.findOrCreate(waId);
    return this.#store.linkIdentity(waId, userRef, at);
  }
}
