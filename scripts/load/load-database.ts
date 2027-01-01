/**
 * The simulator database for a load test, on SQLite (--db sim.sqlite) or PostgreSQL (--database-url), behind the
 * same DatabasePort the app uses (docs/operations/load-testing.md#on-postgresql).
 *
 * A PostgreSQL simulator database is made once from the SQLite one:
 *   DATABASE_URL=postgres://…/jobpilot_sim pnpm db:copy-to-postgres --from /tmp/jobpilot-sim-XXXX/sim.sqlite
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import { openDatabase, type AppDatabase } from '../../packages/persistence/src/open-database.ts';

export type LoadDatabase = {
  database: AppDatabase;
  /** Environment that points the API or worker at this database. */
  env: Record<string, string>;
  kind: 'sqlite' | 'postgres';
  close(): Promise<void>;
};

export function chooseSource(db: string | undefined, url: string | undefined): { db?: string; url?: string } | string {
  if (db && url) return 'Give --db or --database-url, not both.';
  if (url) {
    if (!/^postgres(ql)?:\/\//.test(url)) return '--database-url must be a postgres:// URL.';
    return { url };
  }
  if (!db || !existsSync(db)) return 'Make a database first: pnpm sim:users --users 5000 --jobs 10000 --keep';
  return { db: resolve(db) };
}

/** Opens the simulator database itself (the sign-in test writes only sessions and rate-limit rows, then removes them). */
export async function openLoadDatabase(source: { db?: string; url?: string }, poolSize = 4): Promise<LoadDatabase> {
  if (source.url) {
    const env = { DATABASE_URL: source.url, JOBPILOT_DB_POOL_SIZE: String(poolSize) };
    const database = await openDatabase({ ...process.env, NODE_ENV: 'development', ...env });
    return { database, env, kind: 'postgres', close: async () => { await database.close(); } };
  }
  const env = { DATABASE_URL: '', JOBPILOT_DATABASE: 'sqlite', JOBPILOT_DB_PATH: source.db! };
  const database = await openDatabase({ ...process.env, NODE_ENV: 'development', ...env }, source.db);
  return { database, env, kind: 'sqlite', close: async () => { await database.close(); } };
}

/**
 * A private copy that the test may change freely; the simulator database is never written. SQLite: a file copy.
 * PostgreSQL: CREATE DATABASE … TEMPLATE, a server-side copy that takes seconds even for millions of rows.
 */
export async function openLoadCopy(source: { db?: string; url?: string }, poolSize = 4): Promise<LoadDatabase> {
  if (source.url) {
    const target = new URL(source.url);
    const template = decodeURIComponent(target.pathname.slice(1));
    const name = `jobpilot_load_${process.pid}_${Date.now()}`;
    const admin = new URL(source.url); admin.pathname = '/postgres';
    const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
    try { await sql.unsafe(`CREATE DATABASE ${name} TEMPLATE "${template.replaceAll('"', '""')}"`); } finally { await sql.end(); }
    target.pathname = `/${name}`;
    const opened = await openLoadDatabase({ url: target.toString() }, poolSize);
    return { ...opened, close: async () => {
      await opened.close();
      const drop = postgres(admin.toString(), { max: 1, onnotice: () => {} });
      try { await drop.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await drop.end(); }
    } };
  }
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-load-'));
  const copy = join(directory, 'sim.sqlite');
  copyFileSync(source.db!, copy);
  const opened = await openLoadDatabase({ db: copy }, poolSize);
  return { ...opened, close: async () => { await opened.close(); rmSync(directory, { recursive: true, force: true }); } };
}
