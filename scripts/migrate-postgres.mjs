import { readFileSync } from 'node:fs';
import { PostgresDatabase } from '../packages/persistence/src/postgres-database.ts';

const database = new PostgresDatabase();

try {
  const baseline = readFileSync(
    new URL('../packages/persistence/postgres/001_baseline.sql', import.meta.url),
    'utf8',
  );
  const applied = await database.applyBaseline(baseline, 12);
  process.stdout.write(applied
    ? 'Applied JobPilot PostgreSQL baseline (SQLite source migrations 001–012).\n'
    : 'JobPilot PostgreSQL baseline is already applied.\n');
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown PostgreSQL migration error';
  process.stderr.write('PostgreSQL migration failed: ' + message + '\n');
  process.exitCode = 1;
} finally {
  await database.close();
}
