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
  const composition = readFileSync(join(process.cwd(), 'apps/api/src/composition.ts'), 'utf8');
  assert.match(composition, /new ApiPersistence\(store\)/, 'the API composition root should wire the persistence adapter through ApiPersistence');
  // server.ts is only the HTTP entry point; routes live in apps/api/src/routes and never construct services.
  for (const file of sourceFiles(join(process.cwd(), 'apps/api/src/routes'))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /new [A-Z]\w+(Service|Persistence|Store)\(/, `${file} must take services from composition.ts`);
  }
});

test('layering: packages never import apps; pages never import services', () => {
  const violations: string[] = [];
  for (const file of sourceFiles(join(process.cwd(), 'packages'))) {
    if (/from\s+['"][^'"]*\/apps\//.test(readFileSync(file, 'utf8'))) violations.push(file);
  }
  for (const file of sourceFiles(join(process.cwd(), 'apps/api/src/pages'))) {
    const source = readFileSync(file, 'utf8');
    // Browser scripts may use the API's types (erased before they run); any real import would fail in the browser.
    const forbidden = file.endsWith('.client.ts') ? /^import\s+(?!type\b)|\bimport\(/m : /from\s+['"][^'"]*(packages\/|composition\.ts)/;
    if (forbidden.test(source)) violations.push(file);
  }
  assert.deepEqual(violations, []);
});
