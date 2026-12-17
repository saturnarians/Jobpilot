import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

test('HTTP API completes Phase 1 identity, tenant isolation, profile, CV and persisted application flows', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-api-test-'));
  const port = await findFreePort();
  const deliveryEvents: Array<{ authorization: string | undefined; idempotencyKey: string | undefined; body: any }> = [];
  const deliveryServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    deliveryEvents.push({ authorization: request.headers.authorization, idempotencyKey: request.headers['idempotency-key'] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    response.writeHead(deliveryEvents.length === 1 ? 503 : 202); response.end();
  });
  await new Promise<void>((resolve, reject) => deliveryServer.once('error', reject).listen(0, '127.0.0.1', resolve));
  const deliveryAddress = deliveryServer.address();
  if (!deliveryAddress || typeof deliveryAddress === 'string') throw new Error('Could not start mock email delivery server.');
  let child: ChildProcess | undefined;
  let stderr = '';
  try {
    child = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: String(port), NODE_ENV: 'test', ENABLE_DEV_AUTH: 'false',
        EMAIL_DELIVERY_URL: `http://127.0.0.1:${deliveryAddress.port}/deliver`, EMAIL_DELIVERY_TOKEN: 'integration-test-token',
        JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'), CV_STORAGE_DIR: join(directory, 'private-cvs'), JOBPILOT_ADMIN_TOKEN: 'integration-admin-token', JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const base = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (child.exitCode !== null) throw new Error(`API exited before becoming healthy. ${stderr}`);
      try { const response = await fetch(`${base}/health`); if (response.status === 200) { healthy = true; break; } } catch { /* server is still starting */ }
      await delay(100);
    }
    assert.equal(healthy, true, `API did not become healthy. ${stderr}`);
    assert.equal((await fetch(`${base}/ready`)).status, 200);
    const analysisLauncher = await fetch(`${base}/launch?url=https%3A%2F%2Fexample.com%2Fjobs%2Fanalysis`);
    assert.equal(analysisLauncher.status, 200);
    assert.match(await analysisLauncher.text(), /Start with job analysis/);
    const instantLauncher = await fetch(`${base}/prepare?url=https%3A%2F%2Fexample.com%2Fjobs%2Finstant`);
    assert.equal(instantLauncher.status, 200);
    assert.match(await instantLauncher.text(), /Instant preparation/);
    // Sign-in lands on the dashboard, except for links carrying a task; never on another site.
    const returnTarget = async (returnTo: string) => (await (await fetch(`${base}/login?returnTo=${encodeURIComponent(returnTo)}`)).text()).match(/const returnTo="([^"]*)"/)?.[1];
    for (const path of ['/launch?url=https%3A%2F%2Fexample.com%2Fjob', '/prepare?url=https%3A%2F%2Fexample.com%2Fjob', '/extension/authorize?client_id=x']) assert.equal(await returnTarget(path), path);
    for (const path of ['https://evil.example/launch?url=x', '//evil.example/launch?url=x', '/launch?url=\\evil', '/launcher?url=x', '/launch', '/jobs', '/admin', '']) assert.equal(await returnTarget(path), '/dashboard');

    const request = async (path: string, options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const isBuffer = Buffer.isBuffer(options.body);
      const response = await fetch(`${base}${path}`, {
        method: options.method ?? 'GET',
        headers: { ...(options.body !== undefined && !isBuffer ? { 'content-type': 'application/json' } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.headers ?? {}) },
        body: options.body === undefined ? undefined : isBuffer ? new Uint8Array(options.body as Buffer) : JSON.stringify(options.body),
      });
      let data: any = {};
      try { data = await response.json(); } catch { /* keep status for non-JSON responses */ }
      return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    };

    const registration = await request('/api/v1/auth/register', { method: 'POST', body: { email: 'first@example.com', password: 'correct-horse-battery-42' } });
    assert.equal(registration.status, 202);
    assert.equal(registration.data.data.userId, undefined, 'sign-up never returns account ids');
    // Email is sent after the response (so timing does not reveal whether the account existed); wait for it.
    for (let attempt = 0; attempt < 50 && deliveryEvents.length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(deliveryEvents.length, 2, 'transient 5xx should be retried once');
    assert.equal(deliveryEvents[0].authorization, 'Bearer integration-test-token');
    assert.equal(deliveryEvents[0].body.to, 'first@example.com');
    assert.equal(deliveryEvents[0].body.template, 'jobpilot-email-verification');
    assert.equal(deliveryEvents[0].body.token, registration.data.data.developmentVerificationToken);
    assert.ok(deliveryEvents[0].idempotencyKey);
    assert.equal(deliveryEvents[0].idempotencyKey, deliveryEvents[1].idempotencyKey, 'retry must reuse idempotency key');
    const blockedLogin = await request('/api/v1/auth/login', { method: 'POST', body: { email: 'first@example.com', password: 'correct-horse-battery-42' } });
    assert.equal(blockedLogin.status, 401);
    const verified = await request('/api/v1/auth/verify-email', { method: 'POST', body: { token: registration.data.data.developmentVerificationToken } });
    assert.equal(verified.status, 200);
    const login = await request('/api/v1/auth/login', { method: 'POST', body: { email: 'first@example.com', password: 'correct-horse-battery-42' } });
    assert.equal(login.status, 200);
    assert.ok(login.cookie);

    // Signing up again with a registered email looks exactly like a new sign-up; only the owner's inbox learns more.
    const eventsBefore = deliveryEvents.length;
    const again = await request('/api/v1/auth/register', { method: 'POST', body: { email: 'FIRST@example.com', password: 'a-different-password-99' } });
    assert.equal(again.status, registration.status);
    assert.deepEqual(Object.keys(again.data.data), ['verificationRequired'], 'no development token, no ids, no "taken" error');
    for (let attempt = 0; attempt < 50 && deliveryEvents.length === eventsBefore; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(deliveryEvents.at(-1)!.body.template, 'jobpilot-account-exists');
    assert.equal(deliveryEvents.at(-1)!.body.to, 'first@example.com');
    assert.equal(deliveryEvents.at(-1)!.body.token, undefined, 'the notice carries no token');
    const stillOriginalPassword = await request('/api/v1/auth/login', { method: 'POST', body: { email: 'first@example.com', password: 'correct-horse-battery-42' } });
    assert.equal(stillOriginalPassword.status, 200, 'a second sign-up never changes the existing password');
    const firstIdentity = (await request('/api/v1/auth/me', { cookie: login.cookie })).data.data;
    let cookie = login.cookie!;
    assert.equal((await request('/api/v1/auth/me', { cookie })).status, 200);

    const missingJobConsent = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-no-consent' },
      body: { sourceUrl: 'https://jobs.example.org/role' },
    });
    assert.equal(missingJobConsent.status, 400);
    assert.equal(missingJobConsent.data.error.code, 'CONSENT_REQUIRED');
    const blockedJobUrl = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-blocked-url' },
      body: { sourceUrl: 'http://127.0.0.1/private', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(blockedJobUrl.status, 400);
    assert.equal(blockedJobUrl.data.error.code, 'VALIDATION');

    // The test-only example.com fixture keeps HTTP acceptance deterministic and offline.
    const acceptedIntake = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-success' },
      body: { sourceUrl: 'https://example.com/jobs/success', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(acceptedIntake.status, 202);
    const instantSessionId = acceptedIntake.data.data.sessionId;
    assert.ok(instantSessionId);
    const duplicateIntake = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-success' },
      body: { sourceUrl: 'https://example.com/jobs/success', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(duplicateIntake.status, 202);
    assert.equal(duplicateIntake.data.data.sessionId, instantSessionId);
    assert.equal(duplicateIntake.data.data.created, false);
    const conflictingIntake = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-success' },
      body: { sourceUrl: 'https://example.com/jobs/other', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(conflictingIntake.status, 409);

    const waitForInstantStatus = async (sessionId: string, expected: string) => {
      for (let attempt = 0; attempt < 80; attempt++) {
        const current = await request(`/api/v1/instant-apply/sessions/${sessionId}`, { cookie });
        if (current.status === 200 && current.data.data.status === expected) return current;
        await delay(50);
      }
      throw new Error(`Instant Apply session did not reach ${expected}.`);
    };
    const extractedSession = await waitForInstantStatus(instantSessionId, 'EXTRACTED');
    assert.equal(extractedSession.data.data.job.title, 'Fixture Platform Engineer');
    assert.equal(extractedSession.data.data.job.company, 'Fixture Systems Ltd');

    const retryIntake = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-retry' },
      body: { sourceUrl: 'https://example.com/jobs/fail-once', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(retryIntake.status, 202);
    const retrySessionId = retryIntake.data.data.sessionId;
    await waitForInstantStatus(retrySessionId, 'FAILED');
    const retriedSession = await request(`/api/v1/instant-apply/sessions/${retrySessionId}/retry`, { method: 'POST', cookie });
    assert.equal(retriedSession.status, 200);
    assert.equal(retriedSession.data.data.status, 'PENDING');
    const recoveredRetry = await waitForInstantStatus(retrySessionId, 'EXTRACTED');
    assert.equal(recoveredRetry.data.data.job.title, 'Fixture Platform Engineer');
    assert.equal((await request(`/api/v1/instant-apply/sessions/${retrySessionId}/retry`, { method: 'POST', cookie })).status, 409);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${retrySessionId}/retry`, { method: 'POST', cookie })).status, 409);
    const retryRateLimited = await request(`/api/v1/instant-apply/sessions/${retrySessionId}/retry`, { method: 'POST', cookie });
    assert.equal(retryRateLimited.status, 429);
    assert.equal(retryRateLimited.data.error.code, 'RATE_LIMITED');

    const cancelIntake = await request('/api/v1/instant-apply/intakes', {
      method: 'POST', cookie, headers: { 'idempotency-key': 'instant-cancel' },
      body: { sourceUrl: 'https://example.com/jobs/slow', consent: { processJobPage: true, policyVersion: '1' } },
    });
    assert.equal(cancelIntake.status, 202);
    const cancelSessionId = cancelIntake.data.data.sessionId;
    const cancelledSession = await request(`/api/v1/instant-apply/sessions/${cancelSessionId}/cancel`, { method: 'POST', cookie });
    assert.equal(cancelledSession.status, 200);
    assert.equal(cancelledSession.data.data.status, 'CANCELLED');

    const csrf = await request('/api/v1/profile/facts', { method: 'POST', cookie, headers: { origin: 'https://attacker.example' }, body: { key: 'skills', value: 'TypeScript' } });
    assert.equal(csrf.status, 403);
    const fact = await request('/api/v1/profile/facts', { method: 'POST', cookie, body: { key: 'skills', value: 'TypeScript' } });
    assert.equal(fact.status, 201);

    const db = new DatabaseSync(join(directory, 'jobpilot.sqlite'));
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,1,?,?)`).run('test-source', 'Integration Fixture', 'https://feed.example/jobs', 'Test-owned fixture', 'Fixture attribution', '["feed.example"]', now, now);
    db.prepare(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run('seed-job-1', 'test-source', 'job-1', 'Backend Engineer', 'Example Co', 'Remote', 'REMOTE', 'TypeScript API work', 'https://jobs.example/apply/1', 'https://jobs.example/jobs/1', now, now, now, 'fixture-hash');
    db.close();
    assert.equal((await request('/api/v1/admin/job-sources/health', { cookie, headers: { 'x-admin-token': 'wrong-token' } })).status, 403);
    const sourceHealth = await request('/api/v1/admin/job-sources/health', { cookie, headers: { 'x-admin-token': 'integration-admin-token' } });
    assert.equal(sourceHealth.status, 200);
    assert.equal(sourceHealth.data.data[0].id, 'test-source');
    const jobs = await request('/api/v1/jobs?query=engineer&workMode=REMOTE', { cookie });
    assert.equal(jobs.status, 200);
    assert.equal(jobs.data.pagination.total, 1);
    assert.equal(jobs.data.data[0].id, 'seed-job-1');
    assert.equal(jobs.data.data[0].attribution, 'Fixture attribution');
    assert.equal((await request('/api/v1/jobs/seed-job-1', { cookie })).status, 200);
    assert.equal((await request('/api/v1/jobs/seed-job-1/save', { method: 'POST', cookie })).status, 201);
    assert.equal((await request('/api/v1/jobs/saved', { cookie })).data.data.length, 1);
    assert.equal((await request('/api/v1/jobs/seed-job-1/save', { method: 'PATCH', cookie, body: { status: 'APPLIED' } })).status, 200);
    assert.equal((await request('/api/v1/jobs/saved?status=APPLIED', { cookie })).data.data.length, 1);
    assert.equal((await request('/api/v1/jobs/seed-job-1/prepare', { method: 'POST', cookie, body: { consent: false } })).status, 400);
    const prepared = await request('/api/v1/jobs/seed-job-1/prepare', { method: 'POST', cookie, body: { consent: true } });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.data.data.automatedSubmission, false);
    assert.equal(prepared.data.data.consentRecorded, true);
    const preparationAudit = new DatabaseSync(join(directory, 'jobpilot.sqlite'));
    assert.equal(preparationAudit.prepare("SELECT COUNT(*) AS n FROM application_events WHERE event_type='APPLICATION_PREPARED'").get()?.n, 1);
    preparationAudit.close();
    const match = await request('/api/v1/jobs/seed-job-1/match', { method: 'POST', cookie, body: { keywords: ['TypeScript'], preferredWorkModes: ['REMOTE'] } });
    assert.equal(match.status, 200);
    assert.ok(match.data.data.score >= 35);
    const draft = await request('/api/v1/jobs/seed-job-1/draft-materials', { method: 'POST', cookie });
    assert.equal(draft.status, 201);
    assert.equal(draft.data.data.status, 'NEEDS_USER_REVIEW');
    assert.ok(draft.data.data.claims.some((claim: any) => claim.key === 'skills'));
    assert.equal((await request('/api/v1/materials', { cookie })).data.data.length, 1);
    assert.equal((await request(`/api/v1/materials/${draft.data.data.id}/review`, { method: 'PATCH', cookie, body: { status: 'APPROVED' } })).data.data.reviewStatus, 'APPROVED');

    // M1/M2: profile selection and generation permission are explicit prerequisites.
    const sharedFactId = fact.data.data.id;
    const profileCreated = await request('/api/v1/candidate-profiles', { method: 'POST', cookie, body: {
      name: 'Software Engineer', facts: [{ factId: sharedFactId }], cvDocumentIds: [],
    } });
    assert.equal(profileCreated.status, 201);
    const profileId = profileCreated.data.data.id;
    assert.equal((await request('/api/v1/instant-apply/sessions/'+instantSessionId+'/match', { method: 'POST', cookie, body: {} })).data.error.code, 'PROFILE_REQUIRED');
    const selectedProfile = await request('/api/v1/instant-apply/sessions/'+instantSessionId+'/profile', { method: 'POST', cookie, body: { profileId } });
    assert.equal(selectedProfile.status, 200);
    assert.equal(selectedProfile.data.data.profileVersion, 1);
    assert.equal((await request('/api/v1/generation-preference', { cookie })).data.data.enabled, false);
    assert.equal((await request('/api/v1/generation-preference', { method: 'PATCH', cookie, body: { enabled: true, maxMaterialsPerJob: 5 } })).data.data.enabled, true);
    assert.equal((await request('/api/v1/instant-apply/sessions/'+instantSessionId+'/draft-materials', { method: 'POST', cookie })).status, 403);
    const generationConsent = await request('/api/v1/instant-apply/sessions/'+instantSessionId+'/generation-consent', { method: 'POST', cookie,
      body: { materialTypes: ['COVER_LETTER','TAILORED_CV','SCREENING_ANSWERS'], maxMaterials: 5 } });
    assert.equal(generationConsent.status, 201);

    // IA-3a: Instant Apply sessions reuse matching and the materials review store.
    const sessionMatch = await request(`/api/v1/instant-apply/sessions/${instantSessionId}/match`, {
      method: 'POST', cookie, body: { keywords: ['typescript', 'systems'], preferredWorkModes: ['REMOTE'] },
    });
    assert.equal(sessionMatch.status, 200);
    assert.equal(sessionMatch.data.data.instantApplySessionId, instantSessionId);
    assert.equal(sessionMatch.data.data.jobId, null);
    assert.deepEqual(sessionMatch.data.data.missingTerms, ['systems']);
    assert.ok(sessionMatch.data.data.reasons.includes('Work mode matches a stated preference.'));
    const sessionDraft = await request(`/api/v1/instant-apply/sessions/${instantSessionId}/draft-materials`, { method: 'POST', cookie });
    assert.equal(sessionDraft.status, 201);
    assert.equal(sessionDraft.data.data.instantApplySessionId, instantSessionId);
    assert.equal(sessionDraft.data.data.status, 'NEEDS_USER_REVIEW');
    assert.equal(sessionDraft.data.data.profileId, profileId);
    assert.equal(sessionDraft.data.data.profileVersion, 1);
    assert.ok(sessionDraft.data.data.generationConsentId);
    assert.deepEqual(sessionDraft.data.data.sourceFactIds, []);
    assert.match(sessionDraft.data.data.coverLetter, /Fixture Platform Engineer opportunity at Fixture Systems Ltd/);
    const materialsAfterSessionDraft = (await request('/api/v1/materials', { cookie })).data.data;
    assert.equal(materialsAfterSessionDraft.length, 2);
    assert.equal(materialsAfterSessionDraft.find((item: any) => item.id === sessionDraft.data.data.id).instantApplySessionId, instantSessionId);
    assert.equal(materialsAfterSessionDraft.find((item: any) => item.id === sessionDraft.data.data.id).profileId, profileId);
    assert.deepEqual(materialsAfterSessionDraft.find((item: any) => item.id === sessionDraft.data.data.id).sourceFactIds, []);
    assert.equal((await request(`/api/v1/materials/${sessionDraft.data.data.id}/review`, { method: 'PATCH', cookie, body: { status: 'APPROVED' } })).status, 200);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${cancelSessionId}/match`, { method: 'POST', cookie, body: {} })).status, 409, 'cancelled sessions have no job to match');

    // IA-3b: requirement checklist, user-confirmed facts and evidence-limited drafts.
    const requirementsUrl = `/api/v1/instant-apply/sessions/${instantSessionId}/requirements`;
    const factId = sharedFactId;
    const listed = await request(requirementsUrl, { cookie });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.data.map((item: any) => item.text), ['TypeScript services in production', 'Experience with on-call rotations']);
    assert.deepEqual(listed.data.data.map((item: any) => item.state), ['NOT_EVIDENCED', 'NOT_EVIDENCED']);
    assert.deepEqual(listed.data.data[0].suggestedFactIds, [factId]);
    const linkedUnconfirmed = await request(`${requirementsUrl}/0`, { method: 'PUT', cookie, body: { status: 'HAVE', factId } });
    assert.equal(linkedUnconfirmed.status, 200);
    assert.equal(linkedUnconfirmed.data.data.state, 'NOT_EVIDENCED', 'a linked but unconfirmed fact is not yet evidence');
    assert.equal((await request(`/api/v1/profile/facts/${factId}/confirm`, { method: 'POST', cookie })).data.data.verified, 1);
    await request(`/api/v1/instant-apply/sessions/${instantSessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    await request(`/api/v1/instant-apply/sessions/${instantSessionId}/generation-consent`, { method: 'POST', cookie,
      body: { materialTypes: ['COVER_LETTER','TAILORED_CV','SCREENING_ANSWERS'], maxMaterials: 5 } });
    const linkedConfirmed = await request(`${requirementsUrl}/0`, { method: 'PUT', cookie, body: { status: 'HAVE', factId } });
    assert.equal(linkedConfirmed.data.data.state, 'VERIFIED_MATCH');

    assert.equal((await request(`${requirementsUrl}/1`, { method: 'PUT', cookie, body: { status: 'GAP' } })).data.data.state, 'CONFIRMED_GAP');
    assert.equal((await request(`${requirementsUrl}/1`, { method: 'PUT', cookie, body: { status: 'HAVE', factId: 'someone-elses-fact' } })).status, 400);
    assert.equal((await request(`${requirementsUrl}/5`, { method: 'PUT', cookie, body: { status: 'GAP' } })).status, 400);
    const evidenceDraft = await request(`/api/v1/instant-apply/sessions/${instantSessionId}/draft-materials`, { method: 'POST', cookie });
    assert.equal(evidenceDraft.status, 201);
    assert.deepEqual(evidenceDraft.data.data.claims.map((claim: any) => claim.key), ['skills'], 'session drafts claim only facts linked to a requirement');
    assert.deepEqual(evidenceDraft.data.data.sourceFactIds, [factId]);
    const persistedEvidenceDraft = (await request('/api/v1/materials', { cookie })).data.data.find((item: any) => item.id === evidenceDraft.data.data.id);
    assert.deepEqual(persistedEvidenceDraft.sourceFactIds, [factId]);
    assert.equal(persistedEvidenceDraft.profileVersion, 2);
    await request('/api/v1/profile/facts', { method: 'POST', cookie, body: { key: 'skills', value: 'TypeScript, Node.js' } });
    assert.equal((await request(requirementsUrl, { cookie })).data.data[0].state, 'VERIFIED_MATCH', 'an existing session keeps its immutable confirmed profile snapshot');
    await request(`/api/v1/instant-apply/sessions/${instantSessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    await request(`/api/v1/instant-apply/sessions/${instantSessionId}/generation-consent`, { method: 'POST', cookie,
      body: { materialTypes: ['COVER_LETTER','TAILORED_CV','SCREENING_ANSWERS'], maxMaterials: 5 } });
    const refreshedRequirement = await request(`${requirementsUrl}/0`, { method: 'PUT', cookie, body: { status: 'HAVE', factId } });
    assert.equal(refreshedRequirement.data.data.state, 'NOT_EVIDENCED', 'a newly selected profile version reflects the edited, unconfirmed fact');
    assert.equal((await request(`${requirementsUrl}/1`, { method: 'PUT', cookie, body: { status: null } })).data.data.status, null);

    // IA-3c: tailored CV and screening answers draw only on linked facts; sensitive questions ask the user.
    const sessionUrl = `/api/v1/instant-apply/sessions/${instantSessionId}`;
    const tailoredCv = await request(`${sessionUrl}/tailored-cv`, { method: 'POST', cookie });
    assert.equal(tailoredCv.status, 201);
    assert.equal(tailoredCv.data.data.type, 'TAILORED_CV');
    assert.equal(tailoredCv.data.data.status, 'NEEDS_USER_REVIEW');
    assert.match(tailoredCv.data.data.content, /skills: TypeScript, Node\.js\n  Supports: TypeScript services in production/);
    assert.deepEqual(tailoredCv.data.data.claims.map((claim: any) => claim.key), ['skills']);
    assert.ok(tailoredCv.data.data.warnings.some((warning: string) => /not confirmed/.test(warning)), 'the edited fact is flagged as unconfirmed');
    const screening = await request(`${sessionUrl}/screening-answers`, {
      method: 'POST', cookie, body: { questions: ['Have you built TypeScript services?', 'What is your expected salary?'] },
    });
    assert.equal(screening.status, 201);
    assert.equal(screening.data.data.type, 'SCREENING_ANSWERS');
    assert.deepEqual(screening.data.data.answers.map((answer: any) => answer.status), ['DRAFTED', 'NEEDS_USER_INPUT']);
    assert.equal((await request(`${sessionUrl}/screening-answers`, { method: 'POST', cookie, body: { questions: [] } })).status, 400);
    const materialTypes = (await request('/api/v1/materials', { cookie })).data.data.map((item: any) => item.type);
    assert.ok(materialTypes.includes('TAILORED_CV') && materialTypes.includes('SCREENING_ANSWERS'));

    // IA-3d: the employer handoff accepts only drafts the user approved.
    const handoff = (body: unknown) => request(`${sessionUrl}/prepare`, { method: 'POST', cookie, body });
    const cvId = tailoredCv.data.data.id;
    assert.equal((await request(`/api/v1/materials/${cvId}/export?format=pdf`, { cookie })).status, 409, 'unapproved drafts cannot be exported');
    assert.equal((await handoff({ materialIds: [cvId] })).data.error.code, 'CONSENT_REQUIRED');
    assert.equal((await handoff({ consent: true, materialIds: [] })).status, 400);
    const blocked = await handoff({ consent: true, materialIds: [cvId] });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error.code, 'MATERIALS_NOT_APPROVED');
    assert.deepEqual(blocked.data.error.details.materialIds, [cvId]);
    assert.equal((await handoff({ consent: true, materialIds: [draft.data.data.id] })).status, 404, 'a feed-job draft cannot be used for this session');
    assert.equal((await request(`/api/v1/materials/${cvId}/review`, { method: 'PATCH', cookie, body: { status: 'APPROVED' } })).status, 200);
    for (const [format, magic] of [['docx', 'PK'], ['pdf', '%PDF']]) {
      const exported = await fetch(`${base}/api/v1/materials/${cvId}/export?format=${format}`, { headers: { cookie } });
      assert.equal(exported.status, 200);
      assert.match(exported.headers.get('content-disposition') ?? '', new RegExp(`tailored-cv-.+\\.${format}"$`));
      assert.ok(Buffer.from(await exported.arrayBuffer()).toString('latin1').startsWith(magic));
    }
    assert.equal((await request(`/api/v1/materials/${cvId}/export?format=txt`, { cookie })).status, 400);
    assert.equal((await request(`/api/v1/materials/${cvId}/export?format=pdf`)).status, 401);
    const staleProfileHandoff = await handoff({ consent: true, materialIds: [sessionDraft.data.data.id] });
    assert.equal(staleProfileHandoff.status, 409);
    assert.equal(staleProfileHandoff.data.error.code, 'PROFILE_VERSION_MISMATCH', 'drafts from an older profile snapshot cannot be mixed into a newer preparation');
    const sessionHandoff = await handoff({ consent: true, materialIds: [cvId] });
    assert.equal(sessionHandoff.status, 200);
    assert.equal(sessionHandoff.data.data.applyUrl, 'https://example.com/jobs/success');
    assert.equal(sessionHandoff.data.data.automatedSubmission, false);
    // Click-to-fill gets only confirmed facts and approved drafts from the current profile version.
    const fill = await request(`${sessionUrl}/fill-data`, { cookie });
    assert.equal(fill.status, 200);
    assert.equal(fill.data.data.automatedSubmission, false);
    assert.deepEqual(fill.data.data.fields.map((field: any) => field.key), ['resume', 'cv'],
      'the edited, unconfirmed skills fact and the approved draft from an older profile version are both left out');
    assert.equal(fill.data.data.fields[0].value, tailoredCv.data.data.content);
    assert.equal((await handoff({ consent: true, materialIds: [cvId] })).data.data.applicationId, sessionHandoff.data.data.applicationId, 'a repeated handoff reuses the application');
    assert.equal((await request(`/api/v1/materials/${cvId}/review`, { method: 'PATCH', cookie, body: { status: 'REJECTED' } })).status, 200);
    assert.equal((await handoff({ consent: true, materialIds: [cvId] })).status, 409, 'revoking approval blocks the handoff again');

    const application = await request('/api/v1/applications', { method: 'POST', cookie, headers: { 'idempotency-key': 'same-application' }, body: { jobTitle: 'Engineer', companyName: 'Acme' } });
    assert.equal(application.status, 201);
    const duplicate = await request('/api/v1/applications', { method: 'POST', cookie, headers: { 'idempotency-key': 'same-application' }, body: { jobTitle: 'Engineer', companyName: 'Acme' } });
    assert.equal(duplicate.status, 201);
    assert.equal(duplicate.data.data.id, application.data.data.id);

    // Seed a provider-detected outcome as a trusted worker would, then test user-facing controls.
    const outcomeDb = new DatabaseSync(join(directory, 'jobpilot.sqlite'));
    const outcomeNow = new Date().toISOString();
    const outcomeId = 'outcome-integration-1';
    outcomeDb.prepare(`INSERT INTO application_outcomes(
      id,user_id,tenant_id,application_id,provider,provider_message_id,classifier_version,
      outcome_type,confidence,status,evidence_received_at,detected_at,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      outcomeId, firstIdentity.userId, firstIdentity.tenantId, application.data.data.id,
      'GMAIL', 'fixture-message-1', 'rules-v1', 'INTERVIEW_INVITATION', 0.98, 'RECORDED',
      outcomeNow, outcomeNow, outcomeNow, outcomeNow
    );
    outcomeDb.close();
    const outcomes = await request('/api/v1/outcomes', { cookie });
    assert.equal(outcomes.status, 200);
    assert.equal(outcomes.data.data.length, 1);
    assert.equal(outcomes.data.data[0].id, outcomeId);

    const secondRegistration = await request('/api/v1/auth/register', { method: 'POST', body: { email: 'second@example.com', password: 'correct-horse-battery-43' } });
    assert.equal(secondRegistration.status, 202);
    assert.equal((await request('/api/v1/auth/verify-email', { method: 'POST', body: { token: secondRegistration.data.data.developmentVerificationToken } })).status, 200);
    const secondLogin = await request('/api/v1/auth/login', { method: 'POST', body: { email: 'second@example.com', password: 'correct-horse-battery-43' } });
    assert.equal(secondLogin.status, 200);
    assert.equal((await request(`/api/v1/applications/${application.data.data.id}`, { cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request('/api/v1/outcomes', { cookie: secondLogin.cookie! })).data.data.length, 0);
    assert.equal((await request(`/api/v1/outcomes/${outcomeId}`, { method: 'PATCH', cookie: secondLogin.cookie!, body: { outcomeType: 'REJECTION', reason: 'wrong user' } })).status, 404);
    const correctedOutcome = await request(`/api/v1/outcomes/${outcomeId}`, { method: 'PATCH', cookie, body: { outcomeType: 'RECRUITER_SCREEN', reason: 'Confirmed the message is a recruiter screen' } });
    assert.equal(correctedOutcome.status, 200);
    assert.equal(correctedOutcome.data.data.status, 'CORRECTED');
    assert.equal(correctedOutcome.data.data.outcomeType, 'RECRUITER_SCREEN');
    assert.equal((await request(`/api/v1/outcomes/${outcomeId}/dismiss`, { method: 'POST', cookie, body: { reason: 'False positive after review' } })).status, 200);
    const afterDismiss = await request('/api/v1/outcomes', { cookie });
    assert.equal(afterDismiss.data.data.length, 1);
    assert.equal(afterDismiss.data.data[0].status, 'DISMISSED');
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}`, { cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/retry`, { method: 'POST', cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/cancel`, { method: 'POST', cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/match`, { method: 'POST', cookie: secondLogin.cookie!, body: {} })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/draft-materials`, { method: 'POST', cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/requirements`, { cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/tailored-cv`, { method: 'POST', cookie: secondLogin.cookie! })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/prepare`, { method: 'POST', cookie: secondLogin.cookie!, body: { consent: true, materialIds: ['x'] } })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/screening-answers`, { method: 'POST', cookie: secondLogin.cookie!, body: { questions: ['Any?'] } })).status, 404);
    assert.equal((await request(`/api/v1/instant-apply/sessions/${instantSessionId}/requirements/0`, { method: 'PUT', cookie: secondLogin.cookie!, body: { status: 'GAP' } })).status, 404);
    assert.equal((await request(`/api/v1/profile/facts/${fact.data.data.id}/confirm`, { method: 'POST', cookie: secondLogin.cookie! })).status, 404);

    assert.equal((await request('/api/v1/jobs/saved', { cookie: secondLogin.cookie! })).data.data.length, 0);
    assert.equal((await request('/api/v1/materials', { cookie: secondLogin.cookie! })).data.data.length, 0);
    // Per-user backstop (300/min): this account has used some already, so keep going until it trips; the first user is unaffected.
    let hammered = 0;
    while (hammered < 301 && (await request('/api/v1/jobs/saved', { cookie: secondLogin.cookie! })).status === 200) hammered++;
    assert.ok(hammered > 250 && hammered < 301, `expected a 429 within 300 requests, got ${hammered} OKs`);
    assert.equal((await request('/api/v1/jobs/saved', { cookie: secondLogin.cookie! })).status, 429);
    assert.equal((await request('/api/v1/jobs/saved', { cookie })).status, 200);

    const cv = await request('/api/v1/profile/cv', { method: 'POST', cookie, headers: { 'content-type': 'application/pdf', 'x-file-name': 'resume.pdf' }, body: Buffer.from('%PDF-1.7\nfixture CV') });
    assert.equal(cv.status, 201);
    assert.equal((await request('/api/v1/profile/cv', { cookie })).status, 200);
    const renewed = await request('/api/v1/auth/renew', { method: 'POST', cookie });
    assert.equal(renewed.status, 200);
    cookie = renewed.cookie!;
    assert.equal((await request('/api/v1/auth/logout', { method: 'POST', cookie })).status, 200);
    assert.equal((await request('/api/v1/auth/me', { cookie })).status, 401);
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise<void>((resolve) => child?.once('exit', () => resolve())), delay(2_000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => deliveryServer.close(() => resolve()));
  }
});

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
