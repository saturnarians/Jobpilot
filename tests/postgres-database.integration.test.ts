import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../packages/persistence/src/postgres-database.ts';

const enabled = Boolean(process.env.DATABASE_URL);

test('PostgreSQL adapter connects, binds parameters, and runs scoped transactions', { skip: !enabled }, async () => {
  const database = new PostgresDatabase();
  try {
    assert.equal(await database.healthCheck(), true);

    const rows = await database.query<{ echoed: string }>(
      'SELECT $1::text AS echoed',
      ['parameterized value'],
    );
    assert.equal(rows[0]?.echoed, 'parameterized value');

    const bucket = `integration:${randomUUID()}`;
    assert.equal(await database.consumeRateLimit(bucket, 2, 60_000, 1_000), true);
    assert.equal(await database.consumeRateLimit(bucket, 2, 60_000, 1_001), true);
    assert.equal(await database.consumeRateLimit(bucket, 2, 60_000, 1_002), false);
    assert.equal(await database.consumeRateLimit(bucket, 2, 60_000, 61_001), true);


    const transactional = await database.transaction(async (tx) => {
      const result = await tx.query<{ value: number }>('SELECT $1::integer AS value', [42]);
      return result[0]?.value;
    });
    assert.equal(transactional, 42);

    await assert.rejects(
      database.transaction(async (tx) => {
        await tx.query('SELECT 1');
        throw new Error('rollback sentinel');
      }),
      /rollback sentinel/,
    );

    const schema = await database.query<{ exists: boolean }>(
      "SELECT to_regclass('public.candidate_profiles') IS NOT NULL AS exists",
    );
    assert.equal(schema[0]?.exists, true, 'M1 candidate profile schema must exist after baseline migration');
    const migration = await database.query<{ version: number }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [12],
    );
    assert.equal(migration.length, 1);
  } finally {
    await database.close();
  }
});
