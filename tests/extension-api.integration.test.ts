import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const REDIRECT_URI = `https://${EXTENSION_ID}.chromiumapp.org/`;

test('extension authorization, PKCE exchange and scoped snapshot intake work over HTTP', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-extension-api-'));
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  let stderr = '';
  try {
    child = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENABLE_DEV_AUTH: 'false',
        PORT: String(port),
        JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'),
        CV_STORAGE_DIR: join(directory, 'private-cvs'),
        JOBPILOT_EXTENSION_ID: EXTENSION_ID,
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    let healthy = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) throw new Error(`API exited before becoming healthy. ${stderr}`);
      try { if ((await fetch(`${base}/health`)).status === 200) { healthy = true; break; } } catch { /* API is starting */ }
      await delay(100);
    }
    assert.equal(healthy, true, `API did not become healthy. ${stderr}`);

    const call = async (path: string, options: {
      method?: string; body?: unknown; cookie?: string; origin?: string; token?: string; idempotencyKey?: string; redirect?: 'follow' | 'error' | 'manual';
    } = {}) => {
      const response = await fetch(`${base}${path}`, {
        method: options.method ?? 'GET',
        redirect: options.redirect,
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      let data: any = {};
      if ((response.headers.get('content-type') ?? '').includes('application/json')) {
        try { data = await response.json(); } catch { /* status-only response */ }
      }
      return { status: response.status, data, response };
    };

    const register = async (email: string) => {
      const created = await call('/api/v1/auth/register', { method: 'POST', body: { email, password: 'correct-horse-battery-42' } });
      assert.equal(created.status, 202);
      const verified = await call('/api/v1/auth/verify-email', { method: 'POST', body: { token: created.data.data.developmentVerificationToken } });
      assert.equal(verified.status, 200);
      const login = await call('/api/v1/auth/login', { method: 'POST', body: { email, password: 'correct-horse-battery-42' } });
      assert.equal(login.status, 200);
      return login.response.headers.get('set-cookie')?.split(';')[0] ?? '';
    };

    const cookie = await register('extension-owner@example.test');
    assert.ok(cookie);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const scope = 'instant_apply:intake:create instant_apply:sessions:read';
    const authorizeUrl = `/extension/authorize?client_id=${EXTENSION_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&state=${state}&code_challenge=${challenge}&nonce=${nonce}&scope=${encodeURIComponent(scope)}`;
    const unauthenticated = await call(authorizeUrl, { redirect: 'manual' });
    assert.equal(unauthenticated.status, 302);
    const authorizationPage = await call(authorizeUrl, { cookie });
    assert.equal(authorizationPage.status, 200);
    assert.match(await authorizationPage.response.text(), /Authorize JobPilot extension/);

    const escalated = await call('/api/v1/extension/authorization-codes', {
      method: 'POST', cookie, origin: base,
      body: { extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, state, codeChallenge: challenge, nonce,
        scopes: ['admin:*'] },
    });
    assert.equal(escalated.status, 403, 'the server must reject scope escalation');

    const codeResponse = await call('/api/v1/extension/authorization-codes', {
      method: 'POST', cookie, origin: base,
      body: { extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, state, codeChallenge: challenge, nonce,
        scopes: ['instant_apply:intake:create', 'instant_apply:sessions:read'] },
    });
    assert.equal(codeResponse.status, 201);
    const code = codeResponse.data.data.code;
    assert.equal(code.length, 43);

    const preflight = await call('/api/v1/extension/auth/exchange', { method: 'OPTIONS', origin: EXTENSION_ORIGIN });
    assert.equal(preflight.status, 204);
    const exchanged = await call('/api/v1/extension/auth/exchange', {
      method: 'POST', origin: EXTENSION_ORIGIN,
      body: { code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce },
    });
    assert.equal(exchanged.status, 200);
    const accessToken = exchanged.data.data.accessToken;
    assert.equal(exchanged.data.data.tokenType, 'Bearer');

    const snapshot = {
      title: 'Senior Platform Engineer',
      description: 'Build reliable distributed services.',
      siteName: 'Acme Systems',
      visibleText: 'Senior Platform Engineer. Build reliable distributed services.',
      structuredData: [JSON.stringify({
        '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Senior Platform Engineer',
        hiringOrganization: { name: 'Acme Systems' }, description: 'Build reliable distributed services.',
      })],
    };
    const intake = await call('/api/v1/instant-apply/intakes', {
      method: 'POST', origin: EXTENSION_ORIGIN, token: accessToken, idempotencyKey: 'extension-api-intake-1',
      body: { sourceUrl: 'https://example.com/jobs/senior-platform-engineer',
        consent: { processJobPage: true, policyVersion: '1' }, snapshot },
    });
    assert.equal(intake.status, 202);
    const sessionId = intake.data.data.sessionId;
    let session: any;
    for (let attempt = 0; attempt < 40; attempt++) {
      const read = await call(`/api/v1/instant-apply/sessions/${sessionId}`, { origin: EXTENSION_ORIGIN, token: accessToken });
      assert.equal(read.status, 200);
      session = read.data.data;
      if (session.status === 'EXTRACTED') break;
      await delay(100);
    }
    assert.equal(session.status, 'EXTRACTED');
    assert.equal(session.job.title, 'Senior Platform Engineer');
    assert.equal(session.job.company, 'Acme Systems');

    const fillWithoutScope = await call(`/api/v1/instant-apply/sessions/${sessionId}/fill-data`, { origin: EXTENSION_ORIGIN, token: accessToken });
    assert.equal(fillWithoutScope.status, 403, 'a token without instant_apply:fill:read cannot read fill data');
    const forbidden = await call('/api/v1/applications', { origin: EXTENSION_ORIGIN, token: accessToken });
    assert.equal(forbidden.status, 403, 'extension tokens cannot access unrelated application APIs');
    const withAmbientCookie = await call('/api/v1/instant-apply/intakes', {
      method: 'POST', origin: EXTENSION_ORIGIN, token: accessToken, cookie, idempotencyKey: 'extension-api-intake-cookie',
      body: { sourceUrl: 'https://example.com/jobs/ambient-cookie', consent: { processJobPage: true, policyVersion: '1' }, snapshot },
    });
    assert.equal(withAmbientCookie.status, 202, 'a browser session cookie sent alongside the token must not trigger CSRF rejection');
    const notElevated = await call('/api/v1/applications', { origin: EXTENSION_ORIGIN, token: accessToken, cookie });
    assert.equal(notElevated.status, 403, 'an ambient cookie must not elevate an extension token to full session access');
    const wrongOrigin = await call(`/api/v1/instant-apply/sessions/${sessionId}`, {
      origin: 'chrome-extension://bcdefghijabcdefghijabcdefghijabc', token: accessToken,
    });
    assert.equal(wrongOrigin.status, 403, 'extension tokens must be used by their bound extension origin');
    const noOriginRead = await call(`/api/v1/instant-apply/sessions/${sessionId}`, { token: accessToken });
    assert.equal(noOriginRead.status, 200, 'Chrome omits Origin on extension GETs with host permission');
    const noOriginPost = await call('/api/v1/instant-apply/intakes', {
      method: 'POST', token: accessToken, idempotencyKey: 'extension-api-intake-no-origin',
      body: { sourceUrl: 'https://example.com/jobs/no-origin', consent: { processJobPage: true, policyVersion: '1' }, snapshot },
    });
    assert.equal(noOriginPost.status, 403, 'state-changing extension requests still require the bound origin');

    const secondCookie = await register('another-owner@example.test');
    const secondIntake = await call('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie: secondCookie, origin: base, idempotencyKey: 'second-owner-intake',
      body: { sourceUrl: 'https://example.com/jobs/second-owner', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(secondIntake.status, 202);
    const crossTenant = await call(`/api/v1/instant-apply/sessions/${secondIntake.data.data.sessionId}`, {
      origin: EXTENSION_ORIGIN, token: accessToken,
    });
    assert.equal(crossTenant.status, 404);

    const replay = await call('/api/v1/extension/auth/exchange', {
      method: 'POST', origin: EXTENSION_ORIGIN,
      body: { code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce },
    });
    assert.equal(replay.status, 401);

    const revoked = await call('/api/v1/extension/auth/revoke', { method: 'POST', origin: EXTENSION_ORIGIN, token: accessToken });
    assert.equal(revoked.status, 200);
    const afterRevoke = await call(`/api/v1/instant-apply/sessions/${sessionId}`, { origin: EXTENSION_ORIGIN, token: accessToken });
    assert.equal(afterRevoke.status, 401);
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise<void>((resolve) => child?.once('exit', () => resolve())), delay(2_000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not allocate a port.'));
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
