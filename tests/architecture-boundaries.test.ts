import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

test('API source stays behind the persistence boundary', () => {
  const files = sourceFiles(join(process.cwd(), 'apps/api/src'));
  assert.ok(files.length > 0, 'API source tree should be present');
  const violations: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (/\bstore\.db\b|\.prepare\s*\(|\.exec\s*\(/.test(source)) violations.push(file);
    if (/from\s+['"](?:better-sqlite3|node:sqlite|postgres)['"]/.test(source)) violations.push(file);
  }
  assert.deepEqual(violations, [], 'API handlers must call persistence operations, never database drivers or raw SQL APIs');
  const server = readFileSync(join(process.cwd(), 'apps/api/src/server.ts'), 'utf8');
  assert.match(server, /new ApiPersistence\(store\)/, 'the API composition root should wire the persistence adapter through ApiPersistence');
});
