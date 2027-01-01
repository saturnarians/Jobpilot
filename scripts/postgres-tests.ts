/**
 * Runs the PostgreSQL test set (docs/operations/postgres.md#tests): the schema-parity check, the adapter and pgvector
 * tests, and every test that starts the API, each on its own fresh database cloned from a template.
 *
 *   JOBPILOT_TEST_POSTGRES=postgres://jobpilot:…@127.0.0.1:5432/postgres pnpm test:postgres [--browser]
 *
 * The URL must point at a server where the user may create databases; nothing is written to the database it names.
 * --browser adds the Chrome tests (they need Chromium, as in pnpm test).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const url = process.env.JOBPILOT_TEST_POSTGRES;
if (!url) {
  console.error('Set JOBPILOT_TEST_POSTGRES to a PostgreSQL server the tests may create databases on (see docs/operations/postgres.md#tests).');
  process.exit(2);
}
const browser = process.argv.includes('--browser');
const files = readdirSync('tests').filter((name) => name.endsWith('.test.ts')).map((name) => `tests/${name}`)
  .filter((file) => /startApi\(|freshTestDatabase\(|JOBPILOT_TEST_POSTGRES/.test(readFileSync(file, 'utf8')))
  .filter((file) => browser || !file.includes('.browser.'))
  .sort();
console.log(`Running ${files.length} test files on PostgreSQL.`);
const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--test', '--test-concurrency=4', ...files], {
  // DATABASE_URL is removed: a test that starts its own API on a SQLite file must not be pointed at PostgreSQL.
  stdio: 'inherit', env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'DATABASE_URL')), JOBPILOT_TEST_POSTGRES: url },
});
process.exit(result.status ?? 1);
