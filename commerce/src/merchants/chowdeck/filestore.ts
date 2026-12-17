/**
 * A connection store kept in one file, for the local connect and tools scripts.
 *
 * The row it holds is the same ciphertext the database would hold — this is only a
 * different place to keep it, so a connection can be made before anything is
 * deployed. The file is 0600 and the key beside it is 0600.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ConnectionStore } from './connection.ts';

export interface StoredConnectionRow {
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
  readonly savedAt: number;
  readonly expiresAt: number;
}

export class FileConnectionStore implements ConnectionStore {
  readonly #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  async #read(): Promise<Record<string, StoredConnectionRow>> {
    try {
      return JSON.parse(await readFile(this.#file, 'utf8')) as Record<string, StoredConnectionRow>;
    } catch {
      return {};
    }
  }

  async #write(value: unknown): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    await writeFile(this.#file, JSON.stringify(value, null, 2), { mode: 0o600 });
  }

  async saveOauthConnection(connection: {
    userRefHash: string;
    provider: string;
    iv: string;
    tag: string;
    data: string;
    savedAt: number;
    expiresAt: number;
  }): Promise<void> {
    const all = await this.#read();
    all[`${connection.userRefHash}|${connection.provider}`] = {
      iv: connection.iv,
      tag: connection.tag,
      data: connection.data,
      savedAt: connection.savedAt,
      expiresAt: connection.expiresAt,
    };
    await this.#write(all);
  }

  async oauthConnection(userRefHash: string, provider: string): Promise<StoredConnectionRow | null> {
    const all = await this.#read();
    return all[`${userRefHash}|${provider}`] ?? null;
  }

  async deleteOauthConnection(userRefHash: string, provider: string): Promise<boolean> {
    const all = await this.#read();
    const key = `${userRefHash}|${provider}`;
    if (!(key in all)) return false;
    delete all[key];
    await this.#write(all);
    return true;
  }
}
