import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

test('execution preference and consent HTTP routes enforce authentication, validation and tenant ownership', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-execution-api-'));
  const port = await findFreePort();
  let child: ChildProcess | undefined;
  let stderr = '';

  try {
    child = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        ENABLE_DEV_AUTH: 'false',
        JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'),
        CV_STORAGE_DIR: join(directory, 'private-cvs'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const base = `http://127.0.0.1:${port}`;

    let healthy = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (child.exitCode !== null) throw new Error(`API exited before becoming healthy. ${stderr}`);
      try {
        const response = await fetch(`${base}/health`);
        if (response.status === 200) { healthy = true; break; }
      } catch { /* API is still starting. */ }
      await delay(100);
    }
    assert.equal(healthy, true, `API did not become healthy. ${stderr}`);

    const request = async (path: string, options: {
      method?: string;
      body?: unknown;
      cookie?: string;
      origin?: string;
    } = {}) => {
      const response = await fetch(`${base}${path}`, {
        method: options.method ?? 'GET',
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      let data: any = {};
      try { data = await response.json(); } catch { /* Preserve the status for empty responses. */ }
      return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    };

    const createAccount = async (email: string) => {
      const registration = await request('/api/v1/auth/register', {
        method: 'POST',
        body: { email, password: 'correct-horse-battery-42' },
      });
      assert.equal(registration.status, 201);
      const verified = await request('/api/v1/auth/verify-email', {
        method: 'POST',
        body: { token: registration.data.data.developmentVerificationToken },
      });
      assert.equal(verified.status, 200);
      const login = await request('/api/v1/auth/login', {
        method: 'POST',
        body: { email, password: 'correct-horse-battery-42' },
      });
      assert.equal(login.status, 200);
      assert.ok(login.cookie);
      return login.cookie!;
    };

    const unauthenticated = await request('/api/v1/execution-preference');
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.data.error.code, 'AUTH_REQUIRED');

    const firstCookie = await createAccount('execution-first@example.com');
    const secondCookie = await createAccount('execution-second@example.com');

    const defaultPreference = await request('/api/v1/execution-preference', { cookie: firstCookie });
    assert.equal(defaultPreference.status, 200);
    assert.equal(defaultPreference.data.data.mode, 'APPROVAL_REQUIRED');
    assert.equal(defaultPreference.data.data.updatedAt, null);

    const invalidPreference = await request('/api/v1/execution-preference', {
      method: 'PATCH', cookie: firstCookie, body: { mode: 'UNRESTRICTED' },
    });
    assert.equal(invalidPreference.status, 400);
    assert.equal(invalidPreference.data.error.code, 'VALIDATION');

    const changedPreference = await request('/api/v1/execution-preference', {
      method: 'PATCH', cookie: firstCookie, body: { mode: 'AUTONOMOUS' },
    });
    assert.equal(changedPreference.status, 200);
    assert.equal(changedPreference.data.data.mode, 'AUTONOMOUS');

    const otherTenantPreference = await request('/api/v1/execution-preference', { cookie: secondCookie });
    assert.equal(otherTenantPreference.status, 200);
    assert.equal(otherTenantPreference.data.data.mode, 'APPROVAL_REQUIRED');

    const csrfRejected = await request('/api/v1/execution-consents', {
      method: 'POST', cookie: firstCookie, origin: 'https://attacker.example',
      body: { scope: 'DRAFT' },
    });
    assert.equal(csrfRejected.status, 403);
    assert.equal(csrfRejected.data.error.code, 'CSRF_REJECTED');

    const invalidConsent = await request('/api/v1/execution-consents', {
      method: 'POST', cookie: firstCookie, body: { scope: 'ALL_ACTIONS' },
    });
    assert.equal(invalidConsent.status, 400);
    assert.equal(invalidConsent.data.error.code, 'VALIDATION');

    const granted = await request('/api/v1/execution-consents', {
      method: 'POST', cookie: firstCookie,
      body: { scope: 'DRAFT', target: 'greenhouse.example', policyVersion: 'v1' },
    });
    assert.equal(granted.status, 201);
    const consent = granted.data.data;
    assert.equal(consent.scope, 'DRAFT');
    assert.equal(consent.target, 'greenhouse.example');
    assert.equal(consent.revokedAt, null);
    assert.ok(Date.parse(consent.expiresAt) > Date.now());

    const listed = await request('/api/v1/execution-consents', { cookie: firstCookie });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.data.map((item: any) => item.id), [consent.id]);

    const crossTenantRevoke = await request(`/api/v1/execution-consents/${consent.id}/revoke`, {
      method: 'POST', cookie: secondCookie,
    });
    assert.equal(crossTenantRevoke.status, 404);
    assert.equal(crossTenantRevoke.data.error.code, 'NOT_FOUND');

    const revoked = await request(`/api/v1/execution-consents/${consent.id}/revoke`, {
      method: 'POST', cookie: firstCookie,
    });
    assert.equal(revoked.status, 200);
    assert.ok(revoked.data.data.revokedAt);

    const repeatedRevoke = await request(`/api/v1/execution-consents/${consent.id}/revoke`, {
      method: 'POST', cookie: firstCookie,
    });
    assert.equal(repeatedRevoke.status, 404);
    assert.equal(repeatedRevoke.data.error.code, 'NOT_FOUND');
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((resolve) => child?.once('exit', () => resolve())),
        delay(2_000),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
