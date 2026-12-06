import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function doctor(env: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-doctor-'));
  const result = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/doctor.ts'], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', JOBPILOT_DB_PATH: join(directory, 'db.sqlite'), CV_STORAGE_DIR: join(directory, 'cvs'), ...env },
  });
  return { code: result.status, out: result.stdout };
}

test('a development setup with nothing optional configured is ready, with warnings and fixes', () => {
  const { code, out } = doctor({});
  assert.equal(code, 0);
  assert.match(out, /✓ Database .*schema \d+/);
  assert.match(out, /! AI model +off; templates are used/);
  assert.match(out, /→ JOBPILOT_LLM_PROVIDER=gemini\|openai\|ollama\|llamacpp\|openai-compatible/);
  assert.match(out, /Ready, \d+ warning\(s\)\./);
});

test('production problems are failures, half-configured features are named, and secrets are never printed', () => {
  const { code, out } = doctor({ NODE_ENV: 'production', PAYSTACK_SECRET_KEY: 'sk_live_supersecret', JOBPILOT_LLM_PROVIDER: 'openai', JOBPILOT_LLM_MODEL: 'gpt-4.1-mini' });
  assert.equal(code, 1);
  assert.match(out, /✗ Email +not configured; production will not start/);
  assert.match(out, /✗ Encryption key/);
  assert.match(out, /✗ Sign-in +APP_ORIGIN is required in production/);
  assert.match(out, /✗ Billing +Paystack is half configured/);
  assert.match(out, /✗ AI model +OpenAI requires an API key/);
  assert.doesNotMatch(out, /supersecret/);
});

test('a local model server that is not running is reported with how to start it', () => {
  const { code, out } = doctor({ JOBPILOT_LLM_PROVIDER: 'ollama', JOBPILOT_LLM_MODEL: 'llama3.1:8b', JOBPILOT_LLM_BASE_URL: 'http://127.0.0.1:9/v1' });
  assert.equal(code, 0, 'without --network nothing is contacted');
  assert.match(out, /✓ AI model +ollama · llama3\.1:8b/);
  const live = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/doctor.ts', '--network'], { encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', JOBPILOT_DB_PATH: join(mkdtempSync(join(tmpdir(), 'jd-')), 'db.sqlite'),
      JOBPILOT_LLM_PROVIDER: 'ollama', JOBPILOT_LLM_MODEL: 'llama3.1:8b', JOBPILOT_LLM_BASE_URL: 'http://127.0.0.1:9/v1' } });
  assert.match(live.stdout, /✗ AI model +ollama · llama3\.1:8b: no server at http:\/\/127\.0\.0\.1:9\/v1/);
  assert.match(live.stdout, /→ ollama serve, then ollama pull llama3\.1:8b/);
});
