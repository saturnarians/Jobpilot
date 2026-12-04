import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHmac } from 'node:crypto';

const LEVER_FORM = 'https://jobs.lever.co/fixture/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

async function startApi(env: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-prefill-api-'));
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const child: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
    cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test', ENABLE_DEV_AUTH: 'false', PORT: String(port), JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'),
      CV_STORAGE_DIR: join(directory, 'private-cvs'), JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', ...env },
  });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`API exited early. ${stderr}`);
    try { if ((await fetch(`${base}/health`)).status === 200) break; } catch { /* starting */ }
    await delay(100);
  }
  const request = async (path: string, options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: options.method ?? 'GET',
      headers: { ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.headers ?? {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const type = response.headers.get('content-type') ?? '';
    const data: any = type.includes('application/json') ? await response.json() : { bytes: Buffer.from(await response.arrayBuffer()) };
    return { status: response.status, data, type, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const raw = (path: string, init: RequestInit) => fetch(`${base}${path}`, init);
  const workers: ChildProcess[] = [];
  /** Starts `apps/worker` against the same SQLite file and env, as production does. */
  const startWorker = () => {
    const worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], {
      cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test', JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'), CV_STORAGE_DIR: join(directory, 'private-cvs'),
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_WORKER_POLL_MS: '100', ...env },
    });
    workers.push(worker);
  };
  const stop = () => { for (const worker of workers) worker.kill(); child.kill(); rmSync(directory, { recursive: true, force: true }); };
  return { request, raw, stop, startWorker };
}

async function signIn(request: Awaited<ReturnType<typeof startApi>>['request'], email: string) {
  const created = await request('/api/v1/auth/register', { method: 'POST', body: { email, password: 'correct-horse-battery-42' } });
  await request('/api/v1/auth/verify-email', { method: 'POST', body: { token: created.data.data.developmentVerificationToken } });
  return (await request('/api/v1/auth/login', { method: 'POST', body: { email, password: 'correct-horse-battery-42' } })).cookie!;
}

async function extractedSessionWithProfile(request: Awaited<ReturnType<typeof startApi>>['request'], cookie: string) {
  const intake = await request('/api/v1/instant-apply/intakes', { method: 'POST', cookie, headers: { 'idempotency-key': 'prefill-intake' },
    body: { sourceUrl: 'https://example.com/jobs/success', consent: { processJobPage: true, policyVersion: '1' } } });
  const sessionId = intake.data.data.sessionId as string;
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await request(`/api/v1/instant-apply/sessions/${sessionId}`, { cookie })).data.data.status === 'EXTRACTED') break;
    await delay(100);
  }
  const facts = [];
  for (const [key, value] of [['full name', 'Ada Lovelace'], ['email', 'ada@example.com']]) {
    const fact = await request('/api/v1/profile/facts', { method: 'POST', cookie, body: { key, value } });
    await request(`/api/v1/profile/facts/${fact.data.data.id}/confirm`, { method: 'POST', cookie });
    facts.push({ factId: fact.data.data.id });
  }
  const profile = await request('/api/v1/candidate-profiles', { method: 'POST', cookie, body: { name: 'Engineer', facts, cvDocumentIds: [] } });
  return { sessionId, profileId: profile.data.data.id as string };
}

test('prefill rehearsal API queues, runs on the worker, reports and serves the screenshot; never submits', async () => {
  const api = await startApi({ JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_TEST_PREFILL_FIXTURE: '1' });
  try {
    const cookie = await signIn(api.request, 'prefill-owner@example.test');
    const other = await signIn(api.request, 'prefill-other@example.test');
    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    const path = `/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`;
    const post = (body: unknown, key = 'prefill-1', who = cookie) => api.request(path, { method: 'POST', cookie: who, headers: { 'idempotency-key': key }, body });

    assert.equal((await post({ consent: true, formUrl: LEVER_FORM })).data.error.code, 'PROFILE_REQUIRED');
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    assert.equal((await post({ consent: false, formUrl: LEVER_FORM })).status, 400);
    // The fixture job page is on example.com, which is not a supported form; the user pastes the Lever form link.
    assert.equal((await post({ consent: true })).status, 400);
    assert.equal((await post({ consent: true, formUrl: 'https://boards.greenhouse.io/acme/jobs/1' })).data.error.code, 'PREFILL_DISABLED');
    assert.equal((await post({ consent: true, formUrl: LEVER_FORM }, 'prefill-1', other)).status, 404); // other tenant

    const queued = await post({ consent: true, formUrl: LEVER_FORM });
    assert.equal(queued.status, 202);
    assert.equal(queued.data.data.submitted, false);
    assert.equal((await post({ consent: true, formUrl: LEVER_FORM })).status, 200); // idempotent replay

    let run: any = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      run = (await api.request(path, { cookie })).data.data;
      if (run && !['QUEUED', 'RUNNING'].includes(run.status)) break;
      await delay(100);
    }
    assert.equal(run.status, 'NEEDS_USER_INPUT'); // the fixture form asks a visa question
    assert.equal(run.submitted, false);
    const by = (label: string) => run.fields.find((field: any) => field.label.startsWith(label));
    assert.equal(by('Full name').verified, true);
    assert.equal(by('Email').verified, true);
    assert.equal(by('Do you require visa').status, 'NEEDS_USER_INPUT');
    assert.ok(!JSON.stringify(run).includes('ada@example.com'), 'reports carry no fact values');

    const shot = await api.request(`${path}/${run.id}/screenshot`, { cookie });
    assert.equal(shot.status, 200);
    assert.equal(shot.type, 'image/png');
    assert.ok(shot.data.bytes.length > 0);
    assert.equal((await api.request(`${path}/${run.id}/screenshot`, { cookie: other })).status, 404);
    assert.equal((await api.request(path, { cookie: other })).status, 404);
  } finally { api.stop(); }
});

test('prefill rehearsal is refused when no adapter is enabled', async () => {
  const api = await startApi({ JOBPILOT_TEST_PREFILL_FIXTURE: '1' });
  try {
    const cookie = await signIn(api.request, 'prefill-disabled@example.test');
    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    const refused = await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { method: 'POST', cookie,
      headers: { 'idempotency-key': 'x' }, body: { consent: true, formUrl: LEVER_FORM } });
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, 'PREFILL_DISABLED');
    // Without an encryption key, sensitive answers cannot be saved at all.
    assert.equal((await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { category: 'EEO_GENDER', answer: 'Female' } })).status, 400);
  } finally { api.stop(); }
});

test('autopilot is off by default over HTTP; saved answers are encrypted and per user; no external-login API exists', async () => {
  const api = await startApi({ JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_TEST_PREFILL_FIXTURE: '1', JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') });
  try {
    const cookie = await signIn(api.request, 'autopilot-http@example.test');
    const other = await signIn(api.request, 'autopilot-http-other@example.test');
    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    const submit = await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { method: 'POST', cookie,
      headers: { 'idempotency-key': 'submit-1' }, body: { consent: true, mode: 'SUBMIT', submitConsent: true, formUrl: LEVER_FORM } });
    assert.equal(submit.status, 403);
    assert.equal(submit.data.error.code, 'PREFILL_DISABLED');

    const status = (await api.request('/api/v1/autopilot', { cookie })).data.data;
    assert.deepEqual([status.submitAvailable, status.submitAllowedForYou, status.sensitiveDefaults, status.encryptionConfigured], [false, false, false, true]);
    assert.equal((await api.request('/api/v1/ats-credentials', { method: 'PUT', cookie, body: { host: 'acme.myworkdayjobs.com', username: 'a@b.co', password: 'pw' } })).status, 404);
    const saved = await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { category: 'VISA_SPONSORSHIP', answer: 'No' } });
    assert.equal(saved.status, 200);
    assert.equal((await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { category: 'BOGUS', answer: 'x' } })).status, 400);
    assert.equal((await api.request('/api/v1/application-answers', { cookie })).data.data.length, 1);
    assert.deepEqual((await api.request('/api/v1/application-answers', { cookie: other })).data.data, []);
    assert.equal((await api.request(`/api/v1/application-answers/${saved.data.data.id}`, { method: 'DELETE', cookie: other })).status, 404);
    assert.equal((await api.request(`/api/v1/application-answers/${saved.data.data.id}`, { method: 'DELETE', cookie })).status, 200);

    // Even with a saved sponsorship default, the flag is off, so the rehearsal still leaves the visa question to the user.
    await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { category: 'VISA_SPONSORSHIP', answer: 'No' } });
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { method: 'POST', cookie, headers: { 'idempotency-key': 'r-1' }, body: { consent: true, formUrl: LEVER_FORM } });
    let run: any = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      run = (await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { cookie })).data.data;
      if (run && !['QUEUED', 'RUNNING'].includes(run.status)) break;
      await delay(100);
    }
    assert.equal(run.fields.find((item: any) => item.label.startsWith('Do you require visa')).status, 'NEEDS_USER_INPUT');
    assert.equal(run.submitted, false);
    // The extension's fill data carries no saved answers while the switches are off.
    const fill = await api.request(`/api/v1/instant-apply/sessions/${sessionId}/fill-data`, { cookie });
    assert.ok(!fill.data.data.fields.some((field: any) => field.key === 'sponsorship'));
  } finally { api.stop(); }
});

test('with the answer switches on, the extension receives saved answers to fill in the user\'s own tab', async () => {
  const api = await startApi({ JOBPILOT_AUTOPILOT_REUSE_ANSWERS: 'true', JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') });
  try {
    const cookie = await signIn(api.request, 'extension-answers@example.test');
    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { category: 'VISA_SPONSORSHIP', answer: 'No' } });
    await api.request('/api/v1/application-answers', { method: 'PUT', cookie, body: { question: 'How did you hear about this job?', answer: 'LinkedIn' } });
    const fields = (await api.request(`/api/v1/instant-apply/sessions/${sessionId}/fill-data`, { cookie })).data.data.fields;
    assert.deepEqual(fields.filter((field: any) => ['sponsorship', 'how did you hear about this job'].includes(field.key)).map((field: any) => field.value).sort(), ['LinkedIn', 'No']);
  } finally { api.stop(); }
});

test('structured resume API: validated, versioned, exported, and used for the extension\'s fill data', async () => {
  const api = await startApi({});
  try {
    const cookie = await signIn(api.request, 'resume-http@example.test');
    const other = await signIn(api.request, 'resume-http-other@example.test');
    const resume = { basics: { name: 'Ada Lovelace', email: 'ada.resume@example.com', phone: '+234 800 000 0000', profiles: [{ network: 'LinkedIn', url: 'https://linkedin.com/in/ada' }] },
      work: [{ name: 'Paystack', position: 'Senior Engineer', startDate: '2022-03' }] };
    assert.equal((await api.request('/api/v1/resume', { method: 'PUT', cookie, body: { resume: { basics: { email: 'nope' } } } })).status, 400);
    const saved = await api.request('/api/v1/resume', { method: 'PUT', cookie, body: { resume } });
    assert.equal(saved.data.data.version, 1);
    const stale = await api.request('/api/v1/resume', { method: 'PUT', cookie, body: { resume, expectedVersion: 0 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.currentVersion, 1);
    assert.equal((await api.request('/api/v1/resume', { cookie: other })).data.data, null);
    const exported = await api.request('/api/v1/resume/export', { cookie });
    assert.equal(exported.status, 200);
    assert.match(exported.data.basics.name, /Ada/);

    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    const fields = (await api.request(`/api/v1/instant-apply/sessions/${sessionId}/fill-data`, { cookie })).data.data.fields;
    const by = Object.fromEntries(fields.map((field: any) => [field.key, field.value]));
    assert.equal(by.email, 'ada@example.com', 'a confirmed fact wins over the resume for the same key');
    assert.equal(by.linkedin, 'https://linkedin.com/in/ada');
    assert.equal(by['current company'], 'Paystack');
    assert.ok(!JSON.stringify(fields).toLowerCase().includes('password'));

    // Tailored answers generated through the API reach the extension once the user approves them.
    const sessionPath = `/api/v1/instant-apply/sessions/${sessionId}`;
    const profileFacts = (await api.request(`${sessionPath}/profile`, { cookie })).data.data.facts;
    const nameFact = profileFacts.find((fact: any) => fact.key === 'full name');
    await api.request(`${sessionPath}/requirements/0`, { method: 'PUT', cookie, body: { status: 'HAVE', factId: nameFact.id } });
    await api.request('/api/v1/generation-preference', { method: 'PATCH', cookie, body: { enabled: true, maxMaterialsPerJob: 3 } });
    await api.request(`${sessionPath}/generation-consent`, { method: 'POST', cookie, body: { materialTypes: ['SCREENING_ANSWERS'], maxMaterials: 3 } });
    const drafted = await api.request(`${sessionPath}/screening-answers`, { method: 'POST', cookie, body: { questions: ['What is your full name please?', 'What salary do you expect?'] } });
    assert.equal(drafted.status, 201);
    assert.equal(drafted.data.data.generator.kind, 'TEMPLATE'); // no AI provider configured in tests
    const before = (await api.request(`${sessionPath}/fill-data`, { cookie })).data.data.fields;
    assert.ok(!before.some((field: any) => field.key === 'what is your full name please'), 'unapproved answers are not filled');
    await api.request(`/api/v1/materials/${drafted.data.data.id}/review`, { method: 'PATCH', cookie, body: { status: 'APPROVED' } });
    const after = (await api.request(`${sessionPath}/fill-data`, { cookie })).data.data.fields;
    assert.equal(after.find((field: any) => field.key === 'what is your full name please')?.value, 'Based on my profile: Ada Lovelace.');
    assert.ok(!after.some((field: any) => /salary/.test(field.key)), 'questions left for the user are not filled');
  } finally { api.stop(); }
});

test('billing, account pages, data export and account deletion over HTTP', async () => {
  const api = await startApi({ PAYSTACK_SECRET_KEY: 'sk_test_integration', PAYSTACK_PRO_PLAN_CODE: 'PLN_integration', PAYSTACK_PRO_AMOUNT_KOBO: '500000' });
  try {
    const cookie = await signIn(api.request, 'account-http@example.test');
    const billing = (await api.request('/api/v1/billing', { cookie })).data.data;
    assert.deepEqual([billing.billingEnabled, billing.plan, billing.limits.draftsPerMonth], [true, 'FREE', 15]);

    const body = JSON.stringify({ event: 'charge.success', data: { reference: 'ref_nobody', customer: { customer_code: 'CUS_x' } } });
    const unsigned = await api.request('/api/v1/billing/paystack/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.parse(body) });
    assert.equal(unsigned.status, 401);
    const signature = createHmac('sha512', 'sk_test_integration').update(body).digest('hex');
    const signedResponse = await api.raw('/api/v1/billing/paystack/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': signature }, body });
    assert.equal(signedResponse.status, 200);

    await api.request('/api/v1/resume', { method: 'PUT', cookie, body: { resume: { basics: { name: 'Delete Me', email: 'delete.me@example.com' } } } });
    const exported = await api.request('/api/v1/account/export', { cookie });
    assert.equal(exported.status, 200);
    assert.equal(exported.data.account.email, 'account-http@example.test');
    assert.ok(!JSON.stringify(exported.data).includes('password_hash'));

    assert.equal((await api.request('/api/v1/account/delete', { method: 'POST', cookie, body: { password: 'correct-horse-battery-42', confirm: 'yes' } })).status, 400);
    assert.equal((await api.request('/api/v1/account/delete', { method: 'POST', cookie, body: { password: 'wrong-password-123', confirm: 'DELETE MY ACCOUNT' } })).status, 403);
    assert.equal((await api.request('/api/v1/account/delete', { method: 'POST', cookie, body: { password: 'correct-horse-battery-42', confirm: 'DELETE MY ACCOUNT' } })).status, 200);
    assert.equal((await api.request('/api/v1/resume', { cookie })).status, 401, 'the session ended with the account');
    assert.equal((await api.request('/api/v1/auth/login', { method: 'POST', body: { email: 'account-http@example.test', password: 'correct-horse-battery-42' } })).status, 401);
  } finally { api.stop(); }
});

test('resume and account pages are served with the locked-down CSP', async () => {
  const api = await startApi({});
  try {
    for (const page of ['/resume', '/account']) {
      const response = await api.raw(page, {});
      assert.equal(response.status, 200, page);
      assert.match(response.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
      assert.match(await response.text(), page === '/resume' ? /Your structured resume/ : /Account, billing and your data/);
    }
  } finally { api.stop(); }
});

test('with inline execution off, the separate worker process runs extraction and prefill rehearsals', async () => {
  const env = { JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '1', JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_TEST_PREFILL_FIXTURE: '1' };
  const api = await startApi(env);
  try {
    api.startWorker();
    const cookie = await signIn(api.request, 'worker-process@example.test');
    const { sessionId, profileId } = await extractedSessionWithProfile(api.request, cookie);
    assert.equal((await api.request(`/api/v1/instant-apply/sessions/${sessionId}`, { cookie })).data.data.status, 'EXTRACTED', 'the worker extracted the job');
    await api.request(`/api/v1/instant-apply/sessions/${sessionId}/profile`, { method: 'POST', cookie, body: { profileId } });
    const queued = await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { method: 'POST', cookie, headers: { 'idempotency-key': 'w-1' }, body: { consent: true, formUrl: LEVER_FORM } });
    assert.equal(queued.status, 202);
    let run: any = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      run = (await api.request(`/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { cookie })).data.data;
      if (run && !['QUEUED', 'RUNNING'].includes(run.status)) break;
      await delay(100);
    }
    assert.equal(run.status, 'NEEDS_USER_INPUT');
    assert.equal(run.fields.find((field: any) => field.label === 'Full name').verified, true);
  } finally { api.stop(); }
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
