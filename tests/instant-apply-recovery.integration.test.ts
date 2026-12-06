import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

test('accepted Instant Apply work survives an API process restart and resumes from the durable outbox', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-instant-recovery-'));
  const databasePath = join(directory, 'jobpilot.sqlite');
  const storagePath = join(directory, 'private-cvs');
  const firstPort = await findFreePort();
  const secondPort = await findFreePort();
  let first: ChildProcess | undefined;
  let second: ChildProcess | undefined;
  let worker: ChildProcess | undefined;
  let firstStderr = '';
  let secondStderr = '';
  let workerStderr = '';

  const startApi = (port: number, disableWorker: boolean, onStderr: (chunk: string) => void) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENABLE_DEV_AUTH: 'false',
        PORT: String(port),
        JOBPILOT_DB_PATH: databasePath,
        CV_STORAGE_DIR: storagePath,
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1',
        ...(disableWorker ? { JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '1' } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString()));
    return child;
  };

  const waitHealthy = async (child: ChildProcess, port: number, stderr: () => string) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) throw new Error(`API exited before becoming healthy. ${stderr()}`);
      try {
        const response = await fetch(`${baseUrl}/health`);
        if (response.status === 200) return baseUrl;
      } catch { /* wait for the server to bind */ }
      await delay(100);
    }
    throw new Error(`API did not become healthy. ${stderr()}`);
  };

  const stop = async (child: ChildProcess | undefined) => {
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      delay(3_000),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  };

  try {
    first = startApi(firstPort, true, (chunk) => { firstStderr += chunk; });
    const firstBase = await waitHealthy(first, firstPort, () => firstStderr);
    const registerResponse = await fetch(`${firstBase}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'recovery@example.test', password: 'correct-horse-battery-42' }),
    });
    assert.equal(registerResponse.status, 202);
    const registration = await registerResponse.json() as any;
    const verifyResponse = await fetch(`${firstBase}/api/v1/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: registration.data.developmentVerificationToken }),
    });
    assert.equal(verifyResponse.status, 200);
    const loginResponse = await fetch(`${firstBase}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'recovery@example.test', password: 'correct-horse-battery-42' }),
    });
    assert.equal(loginResponse.status, 200);
    const cookie = loginResponse.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie, 'login must issue the persisted session cookie');

    const intakeResponse = await fetch(`${firstBase}/api/v1/instant-apply/intakes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'idempotency-key': 'restart-recovery-1' },
      body: JSON.stringify({
        sourceUrl: 'https://example.com/jobs/recovered',
        consent: { processJobPage: true, policyVersion: '1' },
      }),
    });
    assert.equal(intakeResponse.status, 202);
    const intake = await intakeResponse.json() as any;
    const sessionId = intake.data.sessionId;
    assert.ok(sessionId);

    const pendingResponse = await fetch(`${firstBase}/api/v1/instant-apply/sessions/${sessionId}`, { headers: { cookie } });
    assert.equal(pendingResponse.status, 200);
    assert.equal((await pendingResponse.json() as any).data.status, 'PENDING');

    const beforeRestart = new DatabaseSync(databasePath);
    assert.equal(beforeRestart.prepare('SELECT status FROM instant_apply_outbox WHERE session_id=?').get(sessionId)?.status, 'PENDING');
    beforeRestart.close();

    // Stop the API while the accepted item is still durably queued but not yet claimed.
    await stop(first);
    first = undefined;

    // The API stays out of the worker role; a distinct process drains the persisted outbox.
    second = startApi(secondPort, true, (chunk) => { secondStderr += chunk; });
    const secondBase = await waitHealthy(second, secondPort, () => secondStderr);
    worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', JOBPILOT_DB_PATH: databasePath,
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_WORKER_POLL_MS: '100' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    worker.stderr?.on('data', (chunk: Buffer) => { workerStderr += chunk.toString(); });
    let recovered: any;
    for (let attempt = 0; attempt < 80; attempt++) {
      const response = await fetch(`${secondBase}/api/v1/instant-apply/sessions/${sessionId}`, { headers: { cookie } });
      if (response.status === 200) {
        recovered = (await response.json() as any).data;
        if (recovered.status === 'EXTRACTED') break;
      }
      await delay(100);
    }

    assert.equal(recovered?.status, 'EXTRACTED', `pending intake was not resumed by the separate worker. ${secondStderr} ${workerStderr}`);
    assert.equal(recovered.job.title, 'Fixture Platform Engineer');
    assert.equal(recovered.job.company, 'Fixture Systems Ltd');

    const afterRestart = new DatabaseSync(databasePath);
    assert.equal(afterRestart.prepare('SELECT status FROM instant_apply_outbox WHERE session_id=?').get(sessionId)?.status, 'COMPLETED');
    afterRestart.close();
  } finally {
    await stop(first);
    await stop(second);
    await stop(worker);
    rmSync(directory, { recursive: true, force: true });
  }
});

async function findFreePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
