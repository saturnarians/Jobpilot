/** In Chrome: the user answers a form's open questions on the JobPilot page, sees the new fill, and submits it there. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const FORM = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

test('open questions are answered on the page, the form is filled again, and Submit sends that fill', { skip: !chrome && 'no Chrome on this machine', timeout: 90_000 }, async (t) => {
  const api = await startApi({ JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'lever-rehearsal',
    JOBPILOT_AUTOPILOT_REUSE_ANSWERS: 'true', JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'), JOBPILOT_TEST_PREFILL_FIXTURE: '1' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'ada@example.com');
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${response.ok ? '' : await response.text()}`);
    return (await response.json() as { data: any }).data;
  };
  const store = new SqliteStore(api.dbPath);
  t.after(() => store.close());
  const user = (await store.queryOne<{ id: string; tenantId: string }>(`SELECT id, tenant_id AS "tenantId" FROM users`))!;
  const intake = new InstantApplyService(store, { validateUrl: async (url) => new URL(url), extract: async (sourceUrl) => ({ method: 'JSON_LD', contentHash: 'hash',
    job: { title: 'Platform Engineer', company: 'Acme', location: 'Remote', description: 'Build things.', employmentType: null, datePosted: null, requirements: [], sourceUrl, finalUrl: sourceUrl } }) });
  const { session } = await intake.createIntake(user.id, user.tenantId, FORM, 'answer-page', '1');
  await intake.processPending();
  const profile = await call('POST', '/api/v1/candidate-profiles', { name: 'Engineer' });
  await call('POST', `/api/v1/instant-apply/sessions/${session.id}/profile`, { profileId: profile.id });
  const now = new Date().toISOString();
  const field = (extra: object) => ({ kind: 'text', required: true, status: 'PLANNED', filled: true, verified: true, locatedByAi: false, draftedByAi: false, source: null, reason: 'From your facts.', ...extra });
  const insert = (id: string, status: string, fields: object[]) => store.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,consent_scope,consented_at,status,reason,report_json,screenshot_base64,plan_fingerprint,created_at,updated_at,completed_at)
    VALUES($1,$2,$3,$4,$1,$5,'lever-rehearsal','PREFILL_REHEARSAL_NO_SUBMIT',$6,$7,'Filled.',$8,'iVBORw0KGgo=','v1:seen',$6,$6,$6)`, [id, session.id, user.id, user.tenantId, `${FORM}/apply`, now, status, JSON.stringify(fields)]);
  const open = (label: string, extra = {}) => field({ label, question: label, status: 'NEEDS_USER_INPUT', filled: false, verified: false, ...extra });
  await insert('11111111-1111-4111-8111-111111111111', 'NEEDS_USER_INPUT', [field({ label: 'Full name' }),
    open('Do you need visa sponsorship to work here?', { kind: 'radio', options: ['Yes', 'No'] }), open('Which tools do you use daily?', { kind: 'checkbox', options: ['Docker', 'Postgres', 'Excel'] }), open('CV', { kind: 'file' })]);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  await page.goto(`${api.base}/instant-apply/sessions/${session.id}`);
  await page.waitForSelector('#prefill-answers:not([hidden])');
  assert.equal(await page.locator('#prefill-submit-box').isVisible(), false, 'nothing to submit while a required question is open');
  assert.equal(await page.locator('.prefill-answer').count(), 2, 'an upload is not a question to type an answer to');
  await page.getByLabel('Do you need visa sponsorship to work here?').selectOption('No');
  await page.getByLabel('Docker').check(); await page.getByLabel('Postgres').check();
  if (process.env.SHOT) { await page.locator('#prefill-answers').scrollIntoViewIfNeeded(); await page.screenshot({ path: process.env.SHOT }); }
  await page.click('#prefill-answers-save');
  await page.waitForFunction((id) => document.getElementById('prefill-answers')!.dataset.run !== id, '11111111-1111-4111-8111-111111111111');
  const answers = await call('GET', '/api/v1/application-answers') as Array<{ question: string; answer: string }>;
  assert.deepEqual(answers.map((item) => [item.question, item.answer]).sort(), [['do you need visa sponsorship to work here', 'No'], ['which tools do you use daily', 'Docker\nPostgres']]);
  const stored = await store.query<{ question: string; answer: string }>('SELECT question,answer FROM application_answers ORDER BY question');
  assert.match(stored[0].answer, /^enc:/, 'a sensitive answer is encrypted even when saved for one question');
  assert.equal(stored[1].answer, 'Docker\nPostgres');

  // The refilled form is complete: the user reviews it and presses Submit on this page.
  await store.execute(`UPDATE prefill_rehearsals SET status='FAILED',completed_at=$1 WHERE status IN ('QUEUED','RUNNING')`, [now]);
  await store.execute(`UPDATE prefill_rehearsals SET created_at='2026-01-01T00:00:00.000Z'`);
  const reviewed = '22222222-2222-4222-8222-222222222222';
  await insert(reviewed, 'READY_FOR_REVIEW', [field({ label: 'Full name' })]);
  await page.reload();
  await page.click('#prefill-submit');
  await page.waitForFunction(() => !document.getElementById('prefill-submit-box')!.checkVisibility());
  assert.deepEqual({ ...await store.queryOne(`SELECT approved_from AS "from",approved_fingerprint AS seen FROM prefill_rehearsals WHERE mode='SUBMIT'`) }, { from: reviewed, seen: 'v1:seen' });
});
