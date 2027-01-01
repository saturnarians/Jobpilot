/**
 * Test databases on PostgreSQL (docs/operations/postgres.md#tests). With JOBPILOT_TEST_POSTGRES set to a server URL
 * (e.g. postgres://jobpilot@127.0.0.1:5432/postgres), every started API gets its own empty database, cloned from a
 * template that is migrated once, so tests never see each other's rows; it is dropped when the API stops.
 */
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { PostgresDatabase } from '../../packages/persistence/src/postgres-database.ts';

const TEMPLATE = 'jobpilot_test_template';

export const testPostgresUrl = (): string | null => process.env.JOBPILOT_TEST_POSTGRES?.trim() || null;

const withDatabase = (server: string, name: string) => { const url = new URL(server); url.pathname = `/${name}`; return url.toString(); };

let template: Promise<void> | null = null;
/** Creates and migrates the template once per test process; parallel test files race safely on the advisory lock. */
function ensureTemplate(server: string): Promise<void> {
  return template ??= (async () => {
    const admin = postgres(server, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe('SELECT pg_advisory_lock(74798)');
      const exists = (await admin.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [TEMPLATE])).length > 0;
      if (!exists) await admin.unsafe(`CREATE DATABASE ${TEMPLATE}`);
      const database = new PostgresDatabase(withDatabase(server, TEMPLATE), { maxConnections: 1 });
      try { await database.migrate(); } finally { await database.close(); }
      await admin.unsafe('SELECT pg_advisory_unlock(74798)');
    } finally { await admin.end({ timeout: 5 }); }
  })();
}

/** A fresh, migrated database: its URL, and a drop() for when the test is done. */
export async function freshTestDatabase(server = testPostgresUrl()!): Promise<{ url: string; drop: () => Promise<void> }> {
  await ensureTemplate(server);
  const name = `jobpilot_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = postgres(server, { max: 1, onnotice: () => {} });
  try {
    // Cloning holds the template briefly; a parallel clone of the same template waits and retries.
    for (let attempt = 0; ; attempt++) {
      try { await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE}`); break; } catch (error) {
        if (attempt > 50 || !/being accessed by other users/.test(String((error as Error).message))) throw error;
        await new Promise((done) => setTimeout(done, 50 + Math.random() * 100));
      }
    }
  } finally { await admin.end({ timeout: 5 }); }
  return {
    url: withDatabase(server, name),
    drop: async () => {
      const dropper = postgres(server, { max: 1, onnotice: () => {} });
      try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await dropper.end({ timeout: 5 }); }
    },
  };
}
