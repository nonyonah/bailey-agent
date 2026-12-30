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

interface ClerkPhone {
  readonly phoneNumber: string;
  readonly verified: boolean;
}

interface ClerkUser {
  readonly id: string;
  readonly phones: readonly ClerkPhone[];
}

function usersFrom(data: unknown): ClerkUser[] {
  const list = Array.isArray(data)
    ? data
    : typeof data === 'object' && data !== null && Array.isArray((data as { data?: unknown }).data)
      ? ((data as { data: unknown[] }).data)
      : [];
  return list.flatMap((entry) => {
    const row = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    const id = typeof row.id === 'string' ? row.id : '';
    const phones = Array.isArray(row.phone_numbers)
      ? row.phone_numbers.flatMap((phone): ClerkPhone[] => {
          const item = typeof phone === 'object' && phone !== null ? (phone as Record<string, unknown>) : {};
          const phoneNumber = typeof item.phone_number === 'string' ? item.phone_number : '';
          // Clerk states a number's state under `verification.status`, not a
          // boolean: a number is proven only when Clerk says it is verified.
          const verification = typeof item.verification === 'object' && item.verification !== null
            ? (item.verification as Record<string, unknown>)
            : {};
          return phoneNumber === '' ? [] : [{ phoneNumber, verified: verification.status === 'verified' }];
        })
      : [];
    return id === '' ? [] : [{ id, phones }];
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
   * The Clerk user a phone number belongs to, only when Clerk says that number
   * is verified there. An unverified number on another account is never proof
   * that the person writing is that account's owner.
   */
  async #phoneOwner(phone: string): Promise<{ id: string; verified: boolean } | null> {
    const found = await this.#call(`/users?phone_number=${encodeURIComponent(phone)}&limit=1`);
    if (found.status >= 400) throw this.#error('could not look the person up', found);
    const user = usersFrom(found.data)[0];
    if (user === undefined) return null;
    return { id: user.id, verified: user.phones.some((entry) => entry.phoneNumber === phone && entry.verified) };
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
    // Only a verified number on an existing account merges the person into it.
    // An unverified one is left alone, and Clerk will not let a second user
    // claim the same number, so the new account is minted without it.
    let mintPhone: string | null = phone;
    if (phone !== null) {
      const owner = await this.#phoneOwner(phone);
      if (owner !== null && owner.verified) return owner.id;
      if (owner !== null) mintPhone = null;
    }
    const created = await this.#call('/users', {
      method: 'POST',
      body: JSON.stringify({ external_id: externalId, ...(mintPhone === null ? {} : { phone_number: [mintPhone] }) }),
    });
    if (created.status < 400) {
      const id = usersFrom([created.data])[0]?.id ?? null;
      if (id !== null) return id;
      throw this.#error('Clerk did not return the user it created', created);
    }
    // Two deliveries of the same first message can race here; the second one
    // finds what the first created instead of failing the person's question.
    const again = await this.#find(`external_id=${encodeURIComponent(externalId)}`);
    if (again !== null) return again;
    if (phone !== null) {
      const owner = await this.#phoneOwner(phone);
      if (owner !== null && owner.verified) return owner.id;
    }
    throw this.#error('could not create the person', created);
  }
}

/**
 * The phone number an alias carries, as one canonical key, so the same number
 * writing on WhatsApp and on iMessage is one person instead of two accounts.
 * Only a channel whose own webhook was verified produces an alias here, so the
 * canonical key is never taken from an unverified number on a Clerk account.
 */
export function phoneIdentityKey(alias: string): string | null {
  const digitsOf = (value: string): string | null => {
    const cleaned = value.replace(/[\s().-]/g, '');
    const match = /^\+?(\d{6,15})$/.exec(cleaned);
    return match === null ? null : match[1]!;
  };
  const direct = digitsOf(alias);
  if (direct !== null) return `tel:+${direct}`;
  if (alias.startsWith('photon:')) {
    const handle = alias.split(':').slice(2).join(':');
    const digits = digitsOf(handle);
    return digits === null ? null : `tel:+${digits}`;
  }
  return null;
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
    // A number that already wrote on another channel is the same person: the
    // canonical phone key is filed when the first channel's alias is minted.
    const phoneKey = phoneIdentityKey(alias);
    if (phoneKey !== null) {
      const digits = phoneKey.slice('tel:+'.length);
      // Every alias already filed for this number, oldest first. The account
      // the number belongs to is the one the canonical key names, else the one
      // its oldest alias was filed under: a split that already happened joins
      // that account instead of staying two people.
      const filed = await this.#store.phoneAliases(digits).catch(() => []);
      const canonical = (await this.#store.identity(phoneKey)) ?? filed[0]?.userRef ?? null;
      if (canonical !== null) {
        const split = filed.some((entry) => entry.userRef !== canonical) || (known !== null && known !== canonical);
        if (split) await this.#store.mergePhoneAliases(digits, canonical).catch(() => undefined);
        if (known === canonical) return known;
        const linkedAlias = await this.#store.linkIdentity(alias, canonical, at);
        await this.#store.linkIdentity(phoneKey, canonical, at).catch(() => undefined);
        return linkedAlias;
      }
    }
    if (known !== null) return known;
    const userRef = await this.#clerk.findOrCreate(alias);
    const linked = await this.#store.linkIdentity(alias, userRef, at);
    if (phoneKey !== null) await this.#store.linkIdentity(phoneKey, linked, at).catch(() => undefined);
    return linked;
  }
}
