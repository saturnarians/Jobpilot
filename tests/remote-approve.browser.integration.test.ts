/** In Chrome: an application sent by an AI assistant is approved by its owner on the JobPilot page, and only there. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const FORM = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const [RUN, REQUEST] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

test('the job page shows the review and its Submit button queues the approved submit', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const api = await startApi({ JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'lever-rehearsal' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'ada@example.com');
  const call = async (method: string, path: string, body: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return (await response.json() as { data: { id: string } }).data;
  };
  const store = new SqliteStore(api.dbPath);
  t.after(() => store.close());
  const user = (await store.queryOne<{ id: string; tenantId: string }>(`SELECT id, tenant_id AS "tenantId" FROM users`))!;
  const intake = new InstantApplyService(store, { validateUrl: async (url) => new URL(url), extract: async (sourceUrl) => ({ method: 'JSON_LD', contentHash: 'hash',
    job: { title: 'Platform Engineer', company: 'Acme', location: 'Remote', description: 'Build things.', employmentType: null, datePosted: null, requirements: [], sourceUrl, finalUrl: sourceUrl } }) });
  const { session } = await intake.createIntake(user.id, user.tenantId, FORM, `remote:${REQUEST}`, '1');
  await intake.processPending();
  const profile = await call('POST', '/api/v1/candidate-profiles', { name: 'Engineer' });
  await call('POST', `/api/v1/instant-apply/sessions/${session.id}/profile`, { profileId: profile.id });
  const now = new Date().toISOString();
  const field = { label: 'Full name', kind: 'text', required: true, status: 'PLANNED', filled: true, verified: true, locatedByAi: false, draftedByAi: false, source: null, reason: 'From your facts.' };
  await store.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,consent_scope,consented_at,status,reason,report_json,screenshot_base64,plan_fingerprint,created_at,updated_at,completed_at)
    VALUES($1,$2,$3,$4,'remote-fill',$5,'lever-rehearsal','PREFILL_REHEARSAL_NO_SUBMIT',$6,'READY_FOR_REVIEW','Filled.',$7,$8,'v1:seen',$6,$6,$6)`,
    [RUN, session.id, user.id, user.tenantId, `${FORM}/apply`, now, JSON.stringify([field]), PICTURE]);
  await store.execute(`INSERT INTO remote_apply_requests(id,user_id,tenant_id,channel,source_url,session_id,rehearsal_id,state,created_at,updated_at) VALUES($1,$2,$3,'mcp',$4,$5,$6,'REVIEW',$7,$7)`,
    [REQUEST, user.id, user.tenantId, FORM, session.id, RUN, now]);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  await page.goto(`${api.base}/instant-apply/sessions/${session.id}`);
  await page.waitForSelector('#remote-submit:not([hidden])');
  assert.match(await page.innerText('#remote-text'), /submits it only if it matches/);
  assert.ok(await page.locator('#prefill-shot').isVisible(), 'the picture is on the same page');
  if (process.env.SHOT) await page.locator('#remote-review').scrollIntoViewIfNeeded().then(() => page.screenshot({ path: process.env.SHOT }));

  // Without a picture nothing can be approved, even by calling the API directly.
  await store.execute('UPDATE prefill_rehearsals SET screenshot_base64=NULL WHERE id=$1', [RUN]);
  await page.click('#remote-submit');
  await page.waitForFunction(() => /no picture of this fill/.test(document.getElementById('remote-text')!.textContent!));
  await store.execute('UPDATE prefill_rehearsals SET screenshot_base64=$1 WHERE id=$2', [PICTURE, RUN]);
  await page.reload();
  await page.click('#remote-submit');
  await page.waitForFunction(() => /^Submitting/.test(document.getElementById('remote-text')!.textContent!));
  assert.equal(await page.locator('#remote-submit').isVisible(), false);
  assert.deepEqual({ ...await store.queryOne(`SELECT approved_from AS "from",approved_fingerprint AS seen,status FROM prefill_rehearsals WHERE mode='SUBMIT'`) },
    { from: RUN, seen: 'v1:seen', status: 'QUEUED' });
});
