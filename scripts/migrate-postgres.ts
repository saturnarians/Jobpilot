/** Brings the PostgreSQL schema at DATABASE_URL up to date (the API also does this when it starts). */
import { PostgresDatabase } from '../packages/persistence/src/postgres-database.ts';

const database = new PostgresDatabase();
try {
  const applied = await database.migrate();
  console.log(applied.length ? `Applied PostgreSQL schema versions: ${applied.join(', ')}.` : 'The PostgreSQL schema is up to date.');
} catch (error) {
  console.error(`PostgreSQL migration failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await database.close();
}
