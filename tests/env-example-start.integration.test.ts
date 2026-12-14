import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the API starts with .env.example copied unchanged, as the README says', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'jobpilot-env-example-'));
  // Only these: a setting in the developer's own shell must not hide a broken example.
  const api = spawn(process.execPath, ['--env-file=.env.example', '--experimental-strip-types', 'apps/api/src/server.ts'], {
    env: { PATH: process.env.PATH, HOME: folder, PORT: '0', JOBPILOT_DB_PATH: join(folder, 'test.sqlite'), CV_STORAGE_DIR: join(folder, 'cvs') },
  });
  let output = '';
  try {
    const started = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 20_000);
      const done = (value: boolean) => { clearTimeout(timer); resolve(value); };
      const read = (chunk: Buffer) => { output += chunk; if (output.includes('JobPilot API listening')) done(true); };
      api.stdout.on('data', read);
      api.stderr.on('data', read);
      api.once('exit', () => done(false));
    });
    assert.ok(started, output);
  } finally {
    if (api.exitCode === null && api.signalCode === null) { const closed = new Promise((resolve) => api.once('exit', resolve)); api.kill('SIGKILL'); await closed; }
    rmSync(folder, { recursive: true, force: true });
  }
});
