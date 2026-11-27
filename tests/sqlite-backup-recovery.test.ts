import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

test('SQLite backup and restored copy remain readable after async persistence operations', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-backup-test-'));
  const source = join(directory, 'jobpilot.sqlite');
  const backup = join(directory, 'jobpilot-backup.sqlite');
  let store: SqliteStore | undefined;
  let backupDb: DatabaseSync | undefined;
  try {
    store = new SqliteStore(source);
    await store.executeScript('CREATE TABLE backup_probe (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await store.execute('INSERT INTO backup_probe(id,value) VALUES($1,$2)', ['probe-1','persisted']);
    store.close();
    store = undefined;

    const output = execFileSync(process.execPath, ['scripts/backup-restore-check.mjs', source, backup], { encoding: 'utf8' });
    const result = JSON.parse(output) as { status: string; restoredCopyIntegrity: string; tableCount: number };
    assert.equal(result.status, 'PASS');
    assert.equal(result.restoredCopyIntegrity, 'ok');
    assert.ok(result.tableCount > 0);

    backupDb = new DatabaseSync(backup, { readOnly: true });
    const row = backupDb.prepare('SELECT value FROM backup_probe WHERE id=?').get('probe-1') as { value: string } | undefined;
    assert.equal(row?.value, 'persisted');
  } finally {
    try { store?.close(); } catch {}
    try { backupDb?.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  }
});
