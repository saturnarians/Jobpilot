/**
 * SQLite and PostgreSQL schemas stay the same (docs/operations/postgres.md#changing-the-schema): the same tables,
 * columns and starter rows, and a PostgreSQL file for every SQLite migration after the shared schema (049).
 * The migration-file check always runs; the database comparison runs with JOBPILOT_TEST_POSTGRES set.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PostgresDatabase } from '../packages/persistence/src/postgres-database.ts';
import { freshTestDatabase, testPostgresUrl } from './support/test-postgres.ts';

const SQLITE_ONLY = /^(job_search|sqlite_)/; // FTS5 search tables: PostgreSQL uses trigram indexes on jobs instead
const VECTORS = new Set(['job_vectors']); // created by the app once the embedding size is known, on both

test('every SQLite migration after 049 has a PostgreSQL migration with the same number', () => {
  const sqlite = readdirSync(new URL('../packages/persistence/migrations/', import.meta.url)).map((name) => Number(name.slice(0, 3))).filter((n) => n > 49);
  const postgres = new Set(readdirSync(new URL('../packages/persistence/postgres/', import.meta.url)).map((name) => Number(name.slice(0, 3))));
  const missing = sqlite.filter((n) => !postgres.has(n));
  assert.deepEqual(missing, [], `add packages/persistence/postgres/${String(missing[0]).padStart(3, '0')}_….sql for each (same change, PostgreSQL SQL)`);
});

test('SQLite and PostgreSQL have the same tables, columns and starter rows', { skip: !testPostgresUrl() && 'set JOBPILOT_TEST_POSTGRES' }, async (t) => {
  const sqlite = new SqliteStore(':memory:');
  const fresh = await freshTestDatabase();
  const postgres = new PostgresDatabase(fresh.url, { maxConnections: 1 });
  t.after(async () => { await postgres.close(); await fresh.drop(); sqlite.close(); });

  const liteTables = (await sqlite.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'"))
    .map((row) => row.name).filter((name) => !SQLITE_ONLY.test(name) && !VECTORS.has(name)).sort();
  const pgTables = (await postgres.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"))
    .map((row) => row.name).filter((name) => !VECTORS.has(name)).sort();
  assert.deepEqual(pgTables, liteTables);

  const differences: string[] = [];
  for (const table of liteTables) {
    const lite = (await sqlite.query<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`)).map((column) => `${column.name}${column.notnull ? ' NOT NULL' : ''}`).sort();
    const pg = (await postgres.query<{ name: string; nullable: string }>(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1`, [table])).map((column) => `${column.name}${column.nullable === 'NO' ? ' NOT NULL' : ''}`).sort();
    // SQLite reports an INTEGER PRIMARY KEY as nullable; PostgreSQL's primary keys are NOT NULL. Compare names, then NOT NULL except keys.
    const names = (columns: string[]) => columns.map((column) => column.replace(' NOT NULL', ''));
    if (JSON.stringify(names(lite)) !== JSON.stringify(names(pg))) differences.push(`${table}: SQLite [${names(lite)}] vs PostgreSQL [${names(pg)}]`);
    const keys = new Set((await postgres.query<{ name: string }>(`SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary`, [table])).map((row) => row.name));
    const notNull = (columns: string[]) => columns.filter((column) => column.endsWith(' NOT NULL') && !keys.has(column.replace(' NOT NULL', '')));
    if (JSON.stringify(notNull(lite)) !== JSON.stringify(notNull(pg))) differences.push(`${table} NOT NULL: SQLite [${notNull(lite)}] vs PostgreSQL [${notNull(pg)}]`);
  }
  assert.deepEqual(differences, []);

  for (const table of liteTables.filter((name) => name !== 'schema_migrations')) {
    const lite = (await sqlite.query(`SELECT * FROM ${table} ORDER BY 1`)).map((row) => JSON.stringify(row));
    const pg = (await postgres.query(`SELECT * FROM ${table} ORDER BY 1`)).map((row) => JSON.stringify(row));
    assert.deepEqual(pg, lite, `starter rows in ${table}`);
  }
  const versions = await postgres.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  assert.equal(versions.at(-1)?.version, (await sqlite.queryOne<{ v: number }>('SELECT MAX(version) AS v FROM schema_migrations'))!.v, 'the same schema version');
});
