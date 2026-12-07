import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every environment variable the code reads must be listed in .env.example (commented or not), so a new setting
 * cannot ship undocumented. Variables that belong to the operating system or CI are listed here instead.
 */
// CHROME_PATH is Stagehand's own fallback; JobPilot's documented setting is JOBPILOT_CHROME_PATH (doctor mirrors both).
const NOT_OURS = new Set(['USER', 'HOME', 'PATH', 'CI', 'GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'RUNNER_TEMP', 'TMPDIR', 'PYTHONPATH', 'CHROME_PATH']);
const ROOTS = ['apps', 'packages', 'services', 'scripts'];
const SKIP = /node_modules|__pycache__|\/dist\/|\/tests?\/|\.test\.|_test\.py|test_/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP.test(path + (statSync(path).isDirectory() ? '/' : ''))) return [];
    return statSync(path).isDirectory() ? files(path) : /\.(ts|mjs|js|py)$/.test(name) ? [path] : [];
  });
}

const PATTERNS = [
  /process\.env\.([A-Z][A-Z0-9_]+)/g,
  /\benv\.([A-Z][A-Z0-9_]+)/g,
  /\benv\[['"]([A-Z][A-Z0-9_]+)['"]\]/g,
  /os\.environ(?:\.get\(|\[)\s*["']([A-Z][A-Z0-9_]+)["']/g,
  /(?:readHeartbeatUrl|minutes)\(\s*'([A-Z][A-Z0-9_]+)'/g,
];

test('.env.example lists every environment variable the code reads', () => {
  const used = new Map<string, string>();
  for (const root of ROOTS) for (const file of files(root)) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of PATTERNS) for (const match of source.matchAll(pattern)) if (!used.has(match[1])) used.set(match[1], file);
  }
  const documented = new Set([...readFileSync('.env.example', 'utf8').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]));
  const missing = [...used].filter(([name]) => !documented.has(name) && !NOT_OURS.has(name)).map(([name, file]) => `${name} (${file})`);
  assert.deepEqual(missing, [], 'Add these to .env.example with a one-line explanation');
  assert.ok(used.size > 60, `expected to find the app's variables, found ${used.size}`);
});

test('the monitoring .env.example has every value init.sh and compose read', () => {
  const example = readFileSync('deploy/monitoring/.env.example', 'utf8');
  const documented = new Set([...example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]));
  const read = new Set([
    ...[...readFileSync('deploy/monitoring/init.sh', 'utf8').matchAll(/\$\{?([A-Z][A-Z0-9_]+)/g)].map((match) => match[1]),
    ...[...readFileSync('deploy/monitoring/compose.yml', 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]+)/g)].map((match) => match[1]),
  ]);
  assert.deepEqual([...read].filter((name) => !documented.has(name) && !NOT_OURS.has(name)), []);
  assert.match(example, /REQUIRED[^\n]*\n(#[^\n]*\n)*JOBPILOT_METRICS_TOKEN=/);
});
