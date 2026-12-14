import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { autopilotFlagsFromEnv } from '../packages/browser-prefill/src/autopilot.ts';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const REDIRECT_URI = `https://${EXTENSION_ID}.chromiumapp.org/`;
const ALL_SCOPES = ['instant_apply:intake:create', 'instant_apply:sessions:read', 'instant_apply:fill:read', 'instant_apply:quick_fill'];

test('one-click quick-fill: picks the only profile, returns confirmed values, drafts only when allowed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-quick-fill-'));
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  let stderr = '';
  try {
    child = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
      cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test', ENABLE_DEV_AUTH: 'false', PORT: String(port), JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'),
        CV_STORAGE_DIR: join(directory, 'private-cvs'), JOBPILOT_EXTENSION_ID: EXTENSION_ID, JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1',
        // No JOBPILOT_LLM_* model: drafts come from the deterministic, fact-linked template drafter.
        JOBPILOT_PREFILL_AI_DRAFTS: 'true', JOBPILOT_LLM_PROVIDER: '' },
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) throw new Error(`API exited early. ${stderr}`);
      try { if ((await fetch(`${base}/health`)).status === 200) break; } catch { /* starting */ }
      await delay(100);
    }

    const call = async (path: string, options: { method?: string; body?: unknown; cookie?: string; origin?: string; token?: string; idempotencyKey?: string } = {}) => {
      const response = await fetch(`${base}${path}`, {
        method: options.method ?? 'GET',
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.origin ? { origin: options.origin } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      let data: any = {};
      try { data = await response.json(); } catch { /* status-only */ }
      return { status: response.status, data, response };
    };

    const created = await call('/api/v1/auth/register', { method: 'POST', body: { email: 'one-click@example.test', password: 'correct-horse-battery-42' } });
    await call('/api/v1/auth/verify-email', { method: 'POST', body: { token: created.data.data.developmentVerificationToken } });
    const login = await call('/api/v1/auth/login', { method: 'POST', body: { email: 'one-click@example.test', password: 'correct-horse-battery-42' } });
    const cookie = login.response.headers.get('set-cookie')!.split(';')[0];
    const asUser = (path: string, method = 'GET', body?: unknown) => call(path, { method, body, cookie, origin: base });

    const fact = await asUser('/api/v1/profile/facts', 'POST', { key: 'email', value: 'ada@example.test' });
    assert.equal(fact.status, 201);
    await asUser(`/api/v1/profile/facts/${fact.data.data.id}/confirm`, 'POST');
    assert.equal((await asUser('/api/v1/candidate-profiles', 'POST', { name: 'Engineer', facts: [{ factId: fact.data.data.id }], cvDocumentIds: [] })).status, 201);

    const tokenFor = async (scopes: string[]) => {
      const verifier = randomBytes(32).toString('base64url');
      const nonce = randomBytes(24).toString('base64url');
      const code = await call('/api/v1/extension/authorization-codes', { method: 'POST', cookie, origin: base, body: {
        extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, state: randomBytes(24).toString('base64url'),
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'), nonce, scopes } });
      assert.equal(code.status, 201, JSON.stringify(code.data));
      const exchanged = await call('/api/v1/extension/auth/exchange', { method: 'POST', origin: EXTENSION_ORIGIN,
        body: { code: code.data.data.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce } });
      assert.equal(exchanged.status, 200);
      return exchanged.data.data.accessToken as string;
    };
    const token = await tokenFor(ALL_SCOPES);
    const quick = (sessionId: string, body: unknown, withToken = token) =>
      call(`/api/v1/instant-apply/sessions/${sessionId}/quick-fill`, { method: 'POST', origin: EXTENSION_ORIGIN, token: withToken, body });

    const intake = await call('/api/v1/instant-apply/intakes', { method: 'POST', origin: EXTENSION_ORIGIN, token, idempotencyKey: 'one-click-1', body: {
      sourceUrl: 'https://example.com/jobs/backend-engineer', consent: { processJobPage: true, policyVersion: '1' },
      snapshot: { title: 'Backend Engineer', description: 'Payments APIs', siteName: 'Acme', visibleText: 'Backend Engineer at Acme. Build payments APIs in TypeScript.', structuredData: [] } } });
    assert.equal(intake.status, 202, JSON.stringify(intake.data));
    const sessionId = intake.data.data.sessionId;
    // The pasted link was recorded as a suggested source: the host only, waiting for an operator (no known board).
    const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
    const reader = new SqliteStore(join(directory, 'jobpilot.sqlite'));
    try {
      assert.deepEqual(reader.db.prepare('SELECT key, status, times_suggested AS times FROM job_source_suggestions').all().map((row: unknown) => ({ ...(row as object) })),
        [{ key: 'host:example.com', status: 'NEEDS_REVIEW', times: 1 }]);
    } finally { reader.close(); }
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await call(`/api/v1/instant-apply/sessions/${sessionId}`, { origin: EXTENSION_ORIGIN, token })).data.data.status === 'EXTRACTED') break;
      await delay(100);
    }

    // The only profile is picked for you, and the fields are your confirmed facts.
    const first = await quick(sessionId, {});
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.data.profileAutoSelected, true);
    assert.equal(first.data.data.automatedSubmission, false);
    // The extension unlocks gender, ethnicity, veteran and disability answers only on this flag (off unless the
    // operator set JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS and an encryption key; this server inherits the test env).
    assert.equal(first.data.data.sensitiveAnswers, autopilotFlagsFromEnv(process.env).sensitiveDefaults);
    assert.ok(first.data.data.fields.some((field: any) => field.key === 'email' && field.value === 'ada@example.test'));
    assert.equal(first.data.data.draftsSkipped, 'NOT_REQUESTED');
    assert.equal((await quick(sessionId, {})).data.data.profileAutoSelected, false, 'chosen once, then kept');

    // Drafting: sensitive questions never go out; nothing happens until generation is on in settings.
    assert.equal((await quick(sessionId, { draftOpenQuestions: true, questions: ['What are your salary expectations?'] })).data.data.draftsSkipped, 'NOTHING_TO_DRAFT');
    assert.equal((await quick(sessionId, { draftOpenQuestions: true, questions: ['Why do you want to work at Acme?'] })).data.data.draftsSkipped, 'GENERATION_DISABLED');
    assert.equal((await asUser('/api/v1/instant-apply/sessions/' + sessionId + '/generation-consent')).data.data, null, 'no consent granted yet');
    assert.equal((await asUser('/api/v1/generation-preference', 'PATCH', { enabled: true, maxMaterialsPerJob: 3 })).status, 200);
    const drafted = await quick(sessionId, { draftOpenQuestions: true, questions: ['Why do you want to work at Acme?'] });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
    const consent = (await asUser('/api/v1/instant-apply/sessions/' + sessionId + '/generation-consent')).data.data;
    assert.deepEqual(consent.materialTypes, ['SCREENING_ANSWERS'], 'the switch grants screening answers for this job only');
    assert.ok(consent.maxMaterials <= 2);
    if (drafted.data.data.drafts.length) {
      assert.ok(drafted.data.data.draftMaterialId);
      const material = (await asUser('/api/v1/materials')).data.data.find((item: any) => item.id === drafted.data.data.draftMaterialId);
      assert.equal(material.reviewStatus, 'NEEDS_USER_REVIEW', 'drafts are saved for review, never approved for you');
    } else {
      assert.equal(drafted.data.data.draftsSkipped, 'NOTHING_TO_DRAFT', 'unsupported answers are left for you, never guessed');
    }

    assert.equal((await quick(sessionId, { questions: Array.from({ length: 11 }, (_, i) => `Question number ${i}?`) })).status, 400);
    assert.equal((await quick(sessionId, { questions: 'Why?' })).status, 400);

    const oldToken = await tokenFor(ALL_SCOPES.slice(0, 3));
    assert.equal((await quick(sessionId, {}, oldToken)).status, 403, 'tokens from before one-click apply must reconnect');
    assert.equal((await call(`/api/v1/instant-apply/sessions/${sessionId}/quick-fill`, { method: 'POST', token, body: {} })).status, 403, 'POSTs need the bound extension origin');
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
