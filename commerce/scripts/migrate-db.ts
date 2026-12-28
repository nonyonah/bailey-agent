/**
 * Copy the commerce database from one Postgres to another (Render → Neon).
 *
 *   node scripts/migrate-db.ts --from postgres://… --to postgres://… [--replace] [--dry-run]
 *
 * The target schema is created by the app's own Store init (CREATE TABLE IF NOT
 * EXISTS plus the additive columns), so the target is exactly what this build
 * expects. Rows are copied in foreign-key order in one transaction, sequences
 * are reset, and every table's row count is compared at the end. Re-running is
 * safe: the target must be empty unless --replace truncates it first.
 */
import { Store } from '../src/core/store.ts';

type Row = Record<string, unknown>;
type Pool = import('pg').Pool;

/** Tables that other tables point at come first, so the copy never breaks a foreign key. */
const FK_ORDER = ['developers', 'orders', 'reservations', 'deliveries'];
const BATCH = 200;

function parseArgs(argv: readonly string[]): { from: string; to: string; replace: boolean; dryRun: boolean } {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--replace' || arg === '--dry-run') {
      flags.add(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      values[arg.slice(2)] = argv[i + 1] ?? '';
      i += 1;
    }
  }
  const from = (values.from ?? process.env.MIGRATE_FROM ?? '').trim();
  const to = (values.to ?? process.env.MIGRATE_TO ?? '').trim();
  if (!/^postgres(ql)?:\/\//.test(from) || !/^postgres(ql)?:\/\//.test(to)) {
    throw new Error('pass --from postgres://… --to postgres://… (or MIGRATE_FROM / MIGRATE_TO)');
  }
  return { from, to, replace: flags.has('--replace'), dryRun: flags.has('--dry-run') };
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return 'unknown';
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function poolFor(url: string): Promise<Pool> {
  const mod = await import('pg');
  const PoolCtor = mod.default?.Pool ?? (mod as unknown as { Pool: typeof import('pg').Pool }).Pool;
  return new PoolCtor({ connectionString: url, max: 2 });
}

async function tableNames(pool: Pool): Promise<string[]> {
  const result = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return (result.rows as Array<{ table_name: string }>).map((row) => row.table_name);
}

async function count(pool: Pool, table: string): Promise<number> {
  const result = await pool.query(`SELECT COUNT(*)::int AS n FROM ${quoteIdent(table)}`);
  return (result.rows[0] as { n: number }).n;
}

async function sharedColumns(source: Pool, target: Pool, table: string): Promise<string[]> {
  const columnsOf = async (pool: Pool): Promise<string[]> => {
    const result = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
      [table],
    );
    return (result.rows as Array<{ column_name: string }>).map((row) => row.column_name);
  };
  const targetColumns = new Set(await columnsOf(target));
  return (await columnsOf(source)).filter((column) => targetColumns.has(column));
}

function orderTables(names: readonly string[]): string[] {
  const ordered: string[] = [];
  for (const first of FK_ORDER) {
    if (names.includes(first)) ordered.push(first);
  }
  for (const name of [...names].sort()) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

function printCounts(counts: ReadonlyMap<string, { source: number; target: number }>): void {
  const width = Math.max(...[...counts.keys()].map((name) => name.length), 5);
  for (const [table, entry] of counts) {
    const flag = entry.source === entry.target ? '' : '  ← differs';
    console.log(`${table.padEnd(width)}  source ${String(entry.source).padStart(6)}  target ${String(entry.target).padStart(6)}${flag}`);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  console.log(`from ${hostOf(options.from)} → to ${hostOf(options.to)}`);

  // The target schema is the app's own: boot a Store against it and close it.
  const store = new Store(options.to);
  await store.close();

  const source = await poolFor(options.from);
  const target = await poolFor(options.to);
  try {
    const sourceTables = await tableNames(source);
    const targetTables = new Set(await tableNames(target));
    const skipped = sourceTables.filter((name) => !targetTables.has(name));
    if (skipped.length > 0) console.log(`skipping tables the target does not have: ${skipped.join(', ')}`);
    const tables = orderTables(sourceTables.filter((name) => targetTables.has(name)));
    if (tables.length === 0) throw new Error('the source has no tables the target knows');

    const counts = new Map<string, { source: number; target: number }>();
    for (const table of tables) {
      counts.set(table, { source: await count(source, table), target: await count(target, table) });
    }
    if (options.dryRun) {
      printCounts(counts);
      return;
    }
    const occupied = [...counts.entries()].filter(([, entry]) => entry.target > 0).map(([name]) => name);
    if (occupied.length > 0 && !options.replace) {
      throw new Error(`the target already has rows in ${occupied.join(', ')}; pass --replace to truncate and copy again`);
    }

    const client = await target.connect();
    try {
      await client.query('BEGIN');
      if (occupied.length > 0) {
        await client.query(`TRUNCATE ${tables.map(quoteIdent).join(', ')} CASCADE`);
      }
      for (const table of tables) {
        const columns = await sharedColumns(source, target, table);
        if (columns.length === 0) continue;
        const rows = (await source.query(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`)).rows as Row[];
        for (let i = 0; i < rows.length; i += BATCH) {
          const batch = rows.slice(i, i + BATCH);
          const params: unknown[] = [];
          const tuples = batch.map((row) => {
            const placeholders = columns.map((column) => {
              params.push(row[column]);
              return `$${params.length}`;
            });
            return `(${placeholders.join(', ')})`;
          });
          await client.query(
            `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES ${tuples.join(', ')}`,
            params,
          );
        }
      }
      // Sequences (events.id) continue after the copied rows instead of colliding.
      for (const table of tables) {
        const serials = await client.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_default LIKE 'nextval(%'`,
          [table],
        );
        for (const row of serials.rows as Array<{ column_name: string }>) {
          const seq = await client.query(`SELECT pg_get_serial_sequence($1, $2) AS seq`, [table, row.column_name]);
          const seqName = (seq.rows[0] as { seq: string | null }).seq;
          if (!seqName) continue;
          const max = await client.query(`SELECT MAX(${quoteIdent(row.column_name)}) AS max FROM ${quoteIdent(table)}`);
          const maxValue = (max.rows[0] as { max: string | number | null }).max;
          await client.query(`SELECT setval($1::regclass, $2, $3)`, [seqName, maxValue === null ? 1 : Number(maxValue), maxValue !== null]);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    let failed = false;
    for (const table of tables) {
      const entry = counts.get(table)!;
      const after = await count(target, table);
      counts.set(table, { source: entry.source, target: after });
      if (after !== entry.source) failed = true;
    }
    printCounts(counts);
    if (failed) throw new Error('row counts differ after the copy');
    console.log('migration complete');
  } finally {
    await source.end();
    await target.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
