/**
 * The database the commerce state lives in: Postgres, because the host it runs on
 * can be replaced at any moment and a file on that disk is not a place to keep
 * somebody's plan.
 *
 * Two drivers behind one small interface. `postgres://` is the real thing over a
 * pool; anything else is a local file for development and tests, run through
 * PGlite — Postgres compiled to WebAssembly — so a laptop test exercises the same
 * SQL, types and `ON CONFLICT` behaviour the deployed server does, without asking
 * anyone to install a database to run `npm test`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function isPostgresUrl(target: string): boolean {
  return /^postgres(ql)?:\/\//.test(target);
}

class PgDb implements Db {
  readonly #pool: import('pg').Pool;
  readonly #client = new AsyncLocalStorage<import('pg').PoolClient>();

  constructor(url: string) {
    // Imported lazily so a development checkout that only uses the local file
    // never pays for a pool it does not open.
    const { Pool } = require('pg') as typeof import('pg');
    this.#pool = new Pool({ connectionString: url, max: 8 });
  }

  async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const client = this.#client.getStore();
    const result = client ? await client.query(sql, params as unknown[]) : await this.#pool.query(sql, params as unknown[]);
    return result.rows as T[];
  }

  async exec(sql: string): Promise<void> {
    const client = this.#client.getStore();
    if (client) await client.query(sql);
    else await this.#pool.query(sql);
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    // A nested call joins the transaction already open on this request.
    if (this.#client.getStore()) return work();
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const value = await this.#client.run(client, work);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

class PGliteDb implements Db {
  readonly #lite: Promise<import('@electric-sql/pglite').PGlite>;
  #inTransaction = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir?: string) {
    this.#lite = (async () => {
      const { PGlite } = await import('@electric-sql/pglite');
      const instance = await PGlite.create(dataDir ?? 'memory://');
      return instance;
    })();
  }

  /** One connection: statements run in order, never interleaved. */
  #run<T>(work: (lite: import('@electric-sql/pglite').PGlite) => Promise<T>): Promise<T> {
    const next = this.#queue.then(async () => work(await this.#lite));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.#run(async (lite) => {
      const result = await lite.query(sql, params as unknown[]);
      return result.rows as T[];
    });
  }

  exec(sql: string): Promise<void> {
    return this.#run(async (lite) => {
      await lite.exec(sql);
    });
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.#inTransaction) return work();
    this.#inTransaction = true;
    try {
      await this.exec('BEGIN');
      const value = await work();
      await this.exec('COMMIT');
      return value;
    } catch (error) {
      await this.exec('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      this.#inTransaction = false;
    }
  }

  async close(): Promise<void> {
    await this.#run(async (lite) => lite.close());
  }
}

/** A Postgres URL, or a path for the local WebAssembly copy. */
export function openDb(target: string): Db {
  return isPostgresUrl(target) ? new PgDb(target) : new PGliteDb(target);
}
