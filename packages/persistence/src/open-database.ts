/**
 * Opens JobPilot's database (docs/operations/postgres.md):
 *
 *   DATABASE_URL set            → PostgreSQL (pgvector, pg_trgm), migrated on start. The production default.
 *   JOBPILOT_DATABASE=sqlite    → one SQLite file (JOBPILOT_DB_PATH), even when DATABASE_URL is set.
 *   neither                     → SQLite for local development and tests, so `pnpm dev` needs no setup.
 *
 * In production, no DATABASE_URL and no explicit JOBPILOT_DATABASE=sqlite is an error: the single-file mode is a
 * choice (one server, one API process), not something to fall into by a missing setting.
 */
import { PostgresDatabase } from './postgres-database.ts';
import { SqliteStore } from './sqlite-store.ts';
import type { DatabasePort } from './database-port.ts';

export type AppDatabase = DatabasePort & { readonly dialect: 'sqlite' | 'postgres'; close(): void | Promise<void> };

export function chosenDatabase(env: Record<string, string | undefined> = process.env): 'sqlite' | 'postgres' {
  const choice = env.JOBPILOT_DATABASE?.trim().toLowerCase();
  if (choice && choice !== 'sqlite' && choice !== 'postgres') throw new Error('JOBPILOT_DATABASE must be sqlite or postgres.');
  if (choice === 'sqlite') return 'sqlite';
  if (choice === 'postgres' || env.DATABASE_URL?.trim()) {
    if (!env.DATABASE_URL?.trim()) throw new Error('JOBPILOT_DATABASE=postgres needs DATABASE_URL.');
    return 'postgres';
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('Set DATABASE_URL (PostgreSQL) for production, or JOBPILOT_DATABASE=sqlite to run on one SQLite file deliberately.');
  }
  return 'sqlite';
}

/** JOBPILOT_DB_POOL_SIZE: connections per process (default 10). API + workers together must stay under the server's max_connections. */
export function poolSize(env: Record<string, string | undefined> = process.env): number {
  const raw = env.JOBPILOT_DB_POOL_SIZE?.trim();
  if (!raw) return 10;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error('JOBPILOT_DB_POOL_SIZE must be a whole number from 1 to 100.');
  return value;
}

export async function openDatabase(env: Record<string, string | undefined> = process.env, sqlitePath?: string): Promise<AppDatabase> {
  if (chosenDatabase(env) === 'sqlite') return new SqliteStore(sqlitePath ?? env.JOBPILOT_DB_PATH);
  const database = new PostgresDatabase(env.DATABASE_URL, { maxConnections: poolSize(env) });
  try {
    await database.migrate();
    await database.purgeExpired();
  } catch (error) {
    await database.close();
    throw error;
  }
  return database;
}
