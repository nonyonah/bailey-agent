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
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
  readonly #pool: Promise<import('pg').Pool>;
  readonly #client = new AsyncLocalStorage<import('pg').PoolClient>();
  readonly #schema: string | null;

  /**
   * A schema per store keeps parallel test files apart on one shared server: every
   * connection lands in it, and it is dropped when the store closes.
   */
  constructor(url: string, schema?: string) {
    this.#schema = schema ?? null;
    // Imported lazily so a development checkout that only uses the local file
    // never pays for a pool it does not open.
    this.#pool = (async () => {
      const pg = await import('pg');
      const Pool = pg.default?.Pool ?? (pg as unknown as { Pool: typeof import('pg').Pool }).Pool;
      return new Pool({
        connectionString: url,
        max: 8,
        ...(schema ? { options: `-c search_path=${schema}` } : {}),
      });
    })();
  }

  #schemaReady: Promise<void> | null = null;

  /** The schema has to exist before a connection's search_path can find it. */
  #ensure(): Promise<void> {
    if (!this.#schema) return Promise.resolve();
    if (!this.#schemaReady) {
      this.#schemaReady = (async () => {
        const pool = await this.#pool;
        const client = await pool.connect();
        try {
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.#schema}`);
        } finally {
          client.release();
        }
      })();
    }
    return this.#schemaReady;
  }

  async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    await this.#ensure();
    const client = this.#client.getStore();
    const result = client ? await client.query(sql, params as unknown[]) : await (await this.#pool).query(sql, params as unknown[]);
    return result.rows as T[];
  }

  async exec(sql: string): Promise<void> {
    await this.#ensure();
    const client = this.#client.getStore();
    if (client) await client.query(sql);
    else await (await this.#pool).query(sql);
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    await this.#ensure();
    // A nested call joins the transaction already open on this request.
    if (this.#client.getStore()) return work();
    const client = await (await this.#pool).connect();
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
    const pool = await this.#pool;
    if (this.#schema) await pool.query(`DROP SCHEMA IF EXISTS ${this.#schema} CASCADE`).catch(() => undefined);
    await pool.end();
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

/**
 * A Postgres URL, or a path for the local WebAssembly copy. `schema` scopes every
 * statement to its own namespace, which is what lets test files share a server.
 */
export function openDb(target: string, schema?: string): Db {
  if (isPostgresUrl(target)) return new PgDb(target, schema);
  // PGlite makes its own data directory but not the folders above it, and a nested
  // local path -- `data/commerce/app.db` -- is the ordinary development shape.
  mkdirSync(dirname(target), { recursive: true });
  return new PGliteDb(target);
}
