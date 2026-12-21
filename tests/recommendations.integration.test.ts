import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { signUp, startApi } from './support/start-api.ts';

test('recommendations API: saved search → refresh → queue → prepare → dismiss', async (t) => {
  // No model configured: rules estimates are used and queued, which keeps this test offline and free.
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '', JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'lin@example.com');
  const headers = { cookie, origin: api.base, 'content-type': 'application/json' };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await fetch(`${api.base}/api/v1/recommendations`)).status, 401);
  await call('PUT', '/api/v1/resume', { expectedVersion: 0, resume: { basics: { name: 'Lin', label: 'Backend Engineer' }, skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL'] }] } });

  const store = new SqliteStore(api.dbPath);
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('greenhouse-fixture','Fixture','https://example.com/feed','Public API','https://example.com/terms',$1,'Fixture','["example.com"]',1,$1,$1)`, [now]);
  for (const [id, title, description] of [['job-1', 'Backend Engineer', 'TypeScript, Node.js and PostgreSQL.'], ['job-2', 'Account Executive', 'Sales.']]) {
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'greenhouse-fixture',$1,$2,'Fixture Systems','Remote','REMOTE',$3,'https://example.com/jobs/' || $1,'https://example.com/jobs/' || $1,$4,$4,$4,$1,$1,0)`, [id, title, description, now]);
  }
  store.close();

  assert.equal((await call('POST', '/api/v1/saved-searches', { name: 'Nothing' })).status, 400);
  const created = await call('POST', '/api/v1/saved-searches', { name: 'Remote', workMode: 'REMOTE', minScore: 7 });
  assert.equal(created.status, 201);
  assert.equal((await call('GET', '/api/v1/saved-searches')).body.data.length, 1);

  const refresh = await call('POST', '/api/v1/recommendations/refresh', {});
  assert.equal(refresh.status, 200);
  assert.deepEqual([refresh.body.data.candidates, refresh.body.data.queued, refresh.body.data.aiScored], [2, 1, 0]);

  const dashboard = (await call('GET', '/api/v1/dashboard')).body.data;
  assert.equal(dashboard.queue.counts.QUEUED, 1);
  assert.ok(dashboard.nextActions.some((action: { id: string }) => action.id === 'queue-new'));
  assert.match(await (await fetch(`${api.base}/jobs`)).text(), /Saved searches/);

  const recs = await call('GET', '/api/v1/recommendations?minScore=7');
  assert.deepEqual(recs.body.data.map((row: { id: string }) => row.id), ['job-1']);
  assert.equal(recs.body.data[0].method, 'RULES');
  assert.equal(recs.body.data[0].queueStatus, 'QUEUED');

  // Prepare needs the same consent as Instant Apply.
  assert.equal((await call('POST', '/api/v1/queue/job-1/prepare', {})).body.error.code, 'CONSENT_REQUIRED');
  const prepared = await call('POST', '/api/v1/queue/job-1/prepare', { consent: { processJobPage: true, policyVersion: '1' } });
  assert.equal(prepared.status, 202);
  assert.equal((await call('POST', '/api/v1/queue/job-1/prepare', { consent: { processJobPage: true, policyVersion: '1' } })).status, 409);
  assert.equal((await call('POST', '/api/v1/queue/job-1/approve')).status, 409, 'not ready until the page is extracted');
  const queue = await call('GET', '/api/v1/queue');
  assert.equal(queue.body.counts.PREPARING + queue.body.counts.READY, 1);
  assert.equal((await call('GET', '/api/v1/queue?status=NOPE')).status, 400);

  assert.equal((await call('POST', '/api/v1/queue/job-1/dismiss')).status, 200);
  assert.equal((await call('GET', '/api/v1/recommendations?minScore=1')).body.data.length, 1, 'only the sales job is left');
  assert.equal((await call('POST', '/api/v1/queue/unknown/dismiss')).status, 404);

  // Another user sees none of it.
  const other = await signUp(api.base, 'sam@example.com');
  const theirs = await (await fetch(`${api.base}/api/v1/saved-searches`, { headers: { cookie: other } })).json();
  assert.deepEqual(theirs.data, []);
  assert.equal((await call('DELETE', `/api/v1/saved-searches/${created.body.data.id}`)).status, 200);
});

test('pipeline API: consent-gated automation and bulk actions with a daily cap', async (t) => {
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '', JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY: '2' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'kim@example.com');
  const headers = { cookie, origin: api.base, 'content-type': 'application/json' };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  await call('PUT', '/api/v1/resume', { expectedVersion: 0, resume: { basics: { name: 'Kim', label: 'Backend Engineer' }, skills: [{ name: 'TypeScript' }] } });
  const store = new SqliteStore(api.dbPath);
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('fixture','Fixture','https://example.com/feed','Public API','https://example.com/terms',$1,'Fixture','["example.com"]',1,$1,$1)`, [now]);
  for (const id of ['a', 'b', 'c']) {
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'fixture',$1,'Backend Engineer','Fixture','Remote','REMOTE','TypeScript.','https://example.com/jobs/' || $1,'https://example.com/jobs/' || $1,$2,$2,$2,$1,$1,0)`, [id, now]);
  }
  store.close();
  const search = (await call('POST', '/api/v1/saved-searches', { name: 'Backend', query: 'backend', minScore: 1 })).body.data;
  await call('POST', '/api/v1/recommendations/refresh', {});

  const status = (await call('GET', '/api/v1/pipeline')).body.data;
  assert.equal(status.caps.preparePerDay, 2);
  assert.match(status.consent.prepare, /automatically retrieve/);
  assert.match(status.consent.fill, /never submit/);

  assert.equal((await call('PUT', `/api/v1/saved-searches/${search.id}/automation`, { autoPrepare: true })).status, 400);
  const on = await call('PUT', `/api/v1/saved-searches/${search.id}/automation`, { autoPrepare: true, consent: { version: status.consent.version, prepare: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.data.autoPrepare, true);
  assert.equal((await call('PUT', `/api/v1/saved-searches/${search.id}/automation`,
    { autoFill: true, candidateProfileId: '00000000-0000-4000-8000-000000000000', consent: { version: status.consent.version, fill: true } })).status, 400, 'not your profile');
  assert.deepEqual(status.submitPortals, [], 'submitting is off on this server');
  const notAutonomous = await call('PUT', `/api/v1/saved-searches/${search.id}/automation`, { autoSubmit: true, consent: { version: status.consent.version, submit: true } });
  assert.equal(notAutonomous.status, 400);
  assert.match(notAutonomous.body.error.message, /Let JobPilot submit for me/);

  assert.equal((await call('POST', '/api/v1/queue/bulk', { action: 'prepare', jobIds: ['a', 'b', 'c'] })).body.error.code, 'CONSENT_REQUIRED');
  assert.equal((await call('POST', '/api/v1/queue/bulk', { action: 'launch', jobIds: ['a'] })).status, 400);
  assert.equal((await call('POST', '/api/v1/queue/bulk', { action: 'dismiss', jobIds: [] })).status, 400);
  const bulk = await call('POST', '/api/v1/queue/bulk', { action: 'prepare', jobIds: ['a', 'b', 'c', 'nope'], consent: { processJobPage: true, policyVersion: '1' } });
  assert.equal(bulk.status, 200);
  assert.deepEqual(bulk.body.data.results.map((item: { jobId: string; ok: boolean; error?: string }) => [item.jobId, item.ok, item.error ?? null]),
    [['a', true, null], ['b', true, null], ['c', false, 'DAILY_CAP'], ['nope', false, 'NOT_FOUND']]);
  assert.deepEqual((await call('GET', '/api/v1/pipeline')).body.data.today, { prepared: 2, fills: 0, submits: 0 });

  const dismissed = await call('POST', '/api/v1/queue/bulk', { action: 'dismiss', jobIds: ['c'] });
  assert.equal(dismissed.body.data.succeeded, 1);
  const approve = await call('POST', '/api/v1/queue/bulk', { action: 'approve', jobIds: ['a', 'c'] });
  assert.equal(approve.status, 200);
  assert.ok(approve.body.data.results.every((item: { ok: boolean; error?: string }) => item.ok || item.error === 'NOT_READY'));
});
