import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

const MIGRATIONS = new URL('../packages/persistence/migrations/', import.meta.url);

test('every gated SQLite migration records the version it is gated on', () => {
  // applyOnce/rebuildOnce skip a migration only when its version row exists; a file that forgets the row
  // re-runs on the next start and fails on its ALTER TABLE. (001–008 are idempotent and run every start.)
  const store = readFileSync(new URL('../packages/persistence/src/sqlite-store.ts', import.meta.url), 'utf8');
  const gated = [...store.matchAll(/(?:applyOnce|rebuildOnce)\((\d+),\s*(?:'[^']+',\s*)?'([^']+\.sql)'\)/g)]
    .map((match) => ({ version: Number(match[1]), file: match[2]! }));
  assert.ok(gated.length >= 8, 'found the gated migrations');
  const files = readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) assert.ok(store.includes(`'${file}'`) || store.includes(`/${file}'`), `${file} is applied by SqliteStore`);
  assert.ok(gated.some((item) => item.file === files.at(-1)), `the newest migration (${files.at(-1)}) is gated with applyOnce/rebuildOnce`);
  for (const { version, file } of gated) {
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    assert.match(sql, new RegExp(`INTO schema_migrations\\s*\\(version,\\s*applied_at\\)\\s*VALUES\\s*\\(${version},`), `${file} must record version ${version}`);
  }
});

test('reopening an existing database applies no migration twice', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jobpilot-migrations-')), 'db.sqlite');
  new SqliteStore(path).close();
  assert.doesNotThrow(() => new SqliteStore(path).close());
});
