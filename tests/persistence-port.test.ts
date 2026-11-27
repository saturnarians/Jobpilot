import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

test('SQLite adapter implements the async persistence port and transaction rollback', async () => {
  const store = new SqliteStore(':memory:');
  try {
    await store.executeScript('CREATE TABLE port_probe (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const inserted = await store.transaction(async (tx) => {
      await tx.execute('INSERT INTO port_probe(id, value) VALUES ($1, $2)', ['first', 'committed']);
      return tx.queryOne<{ id: string; value: string }>(
        'SELECT id, value FROM port_probe WHERE id = $1',
        ['first'],
      );
    });
    assert.deepEqual(inserted, { id: 'first', value: 'committed' });

    await assert.rejects(
      store.transaction(async (tx) => {
        await tx.execute('INSERT INTO port_probe(id, value) VALUES ($1, $2)', ['second', 'rolled-back']);
        throw new Error('rollback sentinel');
      }),
      /rollback sentinel/,
    );
    assert.equal(
      await store.queryOne('SELECT id FROM port_probe WHERE id = $1', ['second']),
      undefined,
    );
    assert.equal((await store.query('SELECT id FROM port_probe ORDER BY id')).length, 1);
  } finally {
    store.close();
  }
});
