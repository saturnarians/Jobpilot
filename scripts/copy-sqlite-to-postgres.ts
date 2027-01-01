/**
 * Copies a JobPilot SQLite database into an empty PostgreSQL database (docs/operations/postgres.md#moving-from-sqlite).
 *
 *   DATABASE_URL=postgres://… pnpm db:copy-to-postgres --from ./.data/jobpilot.sqlite
 *
 * 1. Opens the SQLite file (which brings it to the latest schema) and migrates PostgreSQL.
 * 2. Refuses a target that already has users: this is a one-time move, never a merge.
 * 3. Copies every table in one transaction, with foreign keys checked at commit, in batches.
 * 4. Checks every table's row count matches, or rolls the whole copy back.
 *
 * Not copied: SQLite's search tables (PostgreSQL uses trigram indexes on jobs) and meaning vectors (their format is
 * different; the worker embeds the jobs again when vector search is on). Stop the API, worker and collector first,
 * so nothing is written to the SQLite file while it is copied.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PostgresDatabase } from '../packages/persistence/src/postgres-database.ts';

const { values } = parseArgs({ options: { from: { type: 'string' }, help: { type: 'boolean', default: false } } });
const usage = 'Usage: DATABASE_URL=postgres://… pnpm db:copy-to-postgres --from <jobpilot.sqlite>';
if (values.help) { console.log(usage); process.exit(0); }
const from = values.from ?? process.env.JOBPILOT_DB_PATH;
if (!from || !existsSync(from)) { console.error(`${usage}\nNo SQLite file at ${from ?? '(none given)'}.`); process.exit(2); }
if (!process.env.DATABASE_URL) { console.error(`${usage}\nSet DATABASE_URL to the new, empty PostgreSQL database.`); process.exit(2); }

const SKIP = /^(job_search|sqlite_|schema_migrations$|job_vectors$|job_embeddings$|job_vector_meta$)/;
const MAX_PARAMETERS = 30_000;

const sqlite = new SqliteStore(from);
const postgres = new PostgresDatabase(process.env.DATABASE_URL, { maxConnections: 2 });
const started = performance.now();
try {
  await postgres.migrate();
  const users = await postgres.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM users');
  if (users!.n > 0) throw new Error(`The PostgreSQL database already has ${users!.n} users. Copy into a new, empty database.`);
  const pgTables = new Set((await postgres.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")).map((row) => row.name));
  const tables = (await sqlite.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name"))
    .map((row) => row.name).filter((name) => !SKIP.test(name) && pgTables.has(name));
  const counts: Record<string, number> = {};
  await postgres.transaction(async (tx) => {
    await tx.execute('SET CONSTRAINTS ALL DEFERRED');
    for (const table of tables) {
      const liteColumns = (await sqlite.query<{ name: string }>(`PRAGMA table_info(${table})`)).map((column) => column.name);
      const pgColumns = new Set((await tx.query<{ name: string }>('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table])).map((row) => row.name));
      const columns = liteColumns.filter((column) => pgColumns.has(column));
      // Starter rows (the agents) exist already: the copy's values win.
      const keys = (await tx.query<{ name: string }>(`SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = $1::regclass AND i.indisprimary`, [table])).map((row) => row.name);
      const updates = columns.filter((column) => !keys.includes(column));
      const conflict = keys.length ? ` ON CONFLICT (${keys.join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.map((column) => `${column} = excluded.${column}`).join(', ')}` : 'NOTHING'}` : '';
      const batch = Math.max(1, Math.floor(MAX_PARAMETERS / columns.length));
      let copied = 0;
      for (let offset = 0; ; offset += batch) {
        const rows = await sqlite.query<Record<string, unknown>>(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid LIMIT ${batch} OFFSET ${offset}`);
        if (!rows.length) break;
        const parameters: unknown[] = [];
        const tuples = rows.map((row) => `(${columns.map((column) => { parameters.push(row[column]); return `$${parameters.length}`; }).join(', ')})`);
        await tx.execute(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}${conflict}`, parameters);
        copied += rows.length;
        if (rows.length < batch) break;
      }
      counts[table] = copied;
    }
    // Every table must match, or the transaction (the whole copy) is rolled back.
    const mismatches: string[] = [];
    for (const table of tables) {
      const lite = (await sqlite.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n;
      const pg = (await tx.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n;
      if (lite !== pg) mismatches.push(`${table}: SQLite ${lite}, PostgreSQL ${pg}`);
    }
    if (mismatches.length) throw new Error(`Row counts differ; nothing was copied.\n${mismatches.join('\n')}`);
  });
  await postgres.executeScript('ANALYZE');
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  console.log(JSON.stringify({ status: 'COPIED', tables: tables.length, rows: total, seconds: Math.round((performance.now() - started) / 1000),
    largest: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5), next: 'Set DATABASE_URL for the API, worker and collector, then start them. Vector search re-embeds jobs on its own.' }, null, 2));
} catch (error) {
  console.error(`Copy failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  sqlite.close();
  await postgres.close();
}
