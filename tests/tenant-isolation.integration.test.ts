import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { signUp, startApi } from './support/start-api.ts';

/**
 * Cross-account sweep (docs/operations/security-checks.md). Ada creates one of every kind of resource; Ben then
 * calls every route that takes an id, with Ada's ids and plausible bodies. Two properties must hold:
 *   1. Ben never gets a 2xx, and never sees Ada's email in a response.
 *   2. Ada's full data export is unchanged afterwards (a refused-looking response that still wrote is caught).
 * When you add a route that takes an id, add it to ROUTES below.
 */
const ROUTES: Array<[method: string, path: string, body?: unknown]> = [
  ['GET', '/api/v1/instant-apply/sessions/{session}'],
  ['POST', '/api/v1/instant-apply/sessions/{session}/cancel', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/retry', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/accept', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/match', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/draft-materials', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/tailored-cv', {}],
  ['POST', '/api/v1/instant-apply/sessions/{session}/screening-answers', {}],
  ['GET', '/api/v1/instant-apply/sessions/{session}/fill-data'],
  ['GET', '/api/v1/instant-apply/sessions/{session}/application-files/cv.pdf'],
  ['GET', '/api/v1/instant-apply/sessions/{session}/application-files/cover-letter.txt'],
  ['POST', '/api/v1/instant-apply/sessions/{session}/generation-consent', { scope: 'MATERIALS', policyVersion: '1' }],
  ['POST', '/api/v1/instant-apply/sessions/{session}/generation-consent/revoke', {}],
  ['GET', '/api/v1/instant-apply/sessions/{session}/outreach'],
  ['POST', '/api/v1/instant-apply/sessions/{session}/outreach/contacts', { from: 'manual', name: 'Mallory Evil', title: 'CEO' }],
  ['DELETE', '/api/v1/instant-apply/sessions/{session}/outreach/contacts/{contact}'],
  ['POST', '/api/v1/instant-apply/sessions/{session}/outreach/draft', { contactId: null }],
  ['PUT', '/api/v1/instant-apply/sessions/{session}/outreach/draft', { body: 'Overwritten by someone else.' }],
  ['GET', '/api/v1/instant-apply/sessions/{session}/prefill-rehearsals'],
  ['POST', '/api/v1/instant-apply/sessions/{session}/prefill-rehearsals', { consent: true, formUrl: 'https://example.com/apply' }],
  ['POST', '/api/v1/instant-apply/sessions/{session}/prepare', { consent: true }],
  ['POST', '/api/v1/instant-apply/sessions/{session}/profile', { profileId: '{profile}' }],
  ['POST', '/api/v1/instant-apply/sessions/{session}/quick-fill', {}],
  ['GET', '/api/v1/instant-apply/sessions/{session}/requirements'],
  ['PATCH', '/api/v1/instant-apply/sessions/{session}/requirements/0', { status: 'MET' }],
  ['GET', '/api/v1/candidate-profiles/{profile}'],
  ['PATCH', '/api/v1/candidate-profiles/{profile}', { name: 'Taken over' }],
  ['DELETE', '/api/v1/candidate-profiles/{profile}'],
  ['POST', '/api/v1/candidate-profiles/{profile}/facts/{fact}/confirm-presentation', {}],
  ['POST', '/api/v1/profile/facts/{fact}/confirm', {}],
  ['DELETE', '/api/v1/profile/cv/{cv}'],
  ['GET', '/api/v1/materials/{material}/export?format=txt'],
  ['PATCH', '/api/v1/materials/{material}/review', { status: 'REJECTED' }],
  ['GET', '/api/v1/applications/{application}'],
  ['PATCH', '/api/v1/applications/{application}/status', { status: 'WITHDRAWN' }],
  ['PATCH', '/api/v1/saved-searches/{search}', { name: 'Taken over' }],
  ['POST', '/api/v1/match-suggestions/{suggestion}/accept', {}],
  ['POST', '/api/v1/match-suggestions/{suggestion}/dismiss', {}],
  ['DELETE', '/api/v1/saved-searches/{search}'],
  ['PATCH', '/api/v1/saved-searches/{search}/automation', { autoPrepare: true, consent: true }],
  ['GET', '/api/v1/search-chats/{chat}'],
  ['DELETE', '/api/v1/search-chats/{chat}'],
  ['POST', '/api/v1/search-chats/{chat}/messages', { message: 'remote jobs' }],
  ['PUT', '/api/v1/search-chats/{chat}/proposal', { query: 'taken over' }],
  ['POST', '/api/v1/search-chats/{chat}/save', { name: 'Taken over' }],
  ['DELETE', '/api/v1/search-memory/{memory}'],
  ['DELETE', '/api/v1/application-answers/{answer}'],
  ['GET', '/api/v1/remote-apply/requests/{remote}'],
  ['GET', '/api/v1/remote-apply/requests/{remote}/screenshot'],
  ['POST', '/api/v1/remote-apply/requests/{remote}/approve', {}],
  ['POST', '/api/v1/remote-apply/requests/{remote}/skip', {}],
  ['DELETE', '/api/v1/api-tokens/{token}'],
];

test('another account can never read or change your data through any id-bearing route', async (t) => {
  const api = await startApi({ JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '0', JOBPILOT_LLM_PROVIDER: '', JOBPILOT_SEARCH_PROVIDER: '' });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'ada.private@example.com');
  const ben = await signUp(api.base, 'ben@example.com');
  const as = (cookie: string) => async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json', ...extra },
      body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body as never : JSON.stringify(body) });
    const text = await response.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, text, json };
  };
  const a = as(ada); const b = as(ben);
  const ok = <T extends { status: number; text: string }>(result: T, what: string): T => { assert.ok(result.status < 300, `${what}: ${result.status} ${result.text.slice(0, 200)}`); return result; };

  // Ada's data: one of everything.
  const db = new DatabaseSync(api.dbPath);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at) VALUES ('s','S','https://feed.example/j','Test fixture','S','["feed.example"]',1,?,?)`).run(now, now);
  db.prepare(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
    VALUES ('job-1','s','1','Backend Engineer','Example Co','Remote','REMOTE','TypeScript APIs','https://jobs.example/apply/1','https://jobs.example/1',?,?,?,'h',1)`).run(now, now, now);
  db.close();
  const ids: Record<string, string> = {};
  ids.fact = ok(await a('POST', '/api/v1/profile/facts', { key: 'skills', value: 'TypeScript' }), 'fact').json.data.id;
  ids.profile = ok(await a('POST', '/api/v1/candidate-profiles', { name: 'Backend', facts: [{ factId: ids.fact }], cvDocumentIds: [] }), 'profile').json.data.id;
  ids.cv = ok(await a('POST', '/api/v1/profile/cv', '%PDF-1.4 Ada private CV', { 'content-type': 'application/pdf', 'x-file-name': 'ada.pdf' }), 'cv').json.data.id;
  ok(await a('POST', '/api/v1/jobs/job-1/save', {}), 'save job');
  ok(await a('POST', '/api/v1/jobs/job-1/prepare', { consent: true }), 'prepare');
  ids.material = ok(await a('POST', '/api/v1/jobs/job-1/draft-materials', {}), 'material').json.data.id;
  ids.application = ok(await a('GET', '/api/v1/applications'), 'applications').json.data[0].id;
  const intake = ok(await a('POST', '/api/v1/instant-apply/intakes', { sourceUrl: 'https://example.com/jobs/1', consent: { processJobPage: true, policyVersion: '1' } }, { 'idempotency-key': 'ada-1' }), 'intake');
  ids.session = intake.json.data.sessionId;
  for (let i = 0; i < 60 && (await a('GET', `/api/v1/instant-apply/sessions/${ids.session}`)).json.data.status !== 'EXTRACTED'; i++) await new Promise((r) => setTimeout(r, 100));
  ids.contact = ok(await a('POST', `/api/v1/instant-apply/sessions/${ids.session}/outreach/contacts`, { from: 'manual', name: 'Ada Contact', title: 'CTO' }), 'contact').json.data.added[0].id;
  ok(await a('POST', `/api/v1/instant-apply/sessions/${ids.session}/outreach/draft`, { contactId: ids.contact }), 'draft');
  ids.search = ok(await a('POST', '/api/v1/saved-searches', { name: 'Ada search', query: 'backend' }), 'search').json.data.id;
  ids.chat = ok(await a('POST', '/api/v1/search-chats', {}), 'chat').json.data.id;
  ok(await a('POST', `/api/v1/search-chats/${ids.chat}/messages`, { message: 'Backend roles in Lagos' }), 'chat message');
  ids.memory = ok(await a('POST', '/api/v1/search-memory', { kind: 'LOCATION', value: 'Lagos' }), 'memory').json.data.id;
  ids.answer = ok(await a('PUT', '/api/v1/application-answers', { question: 'Why do you want to work here?', answer: 'Ada private answer' }), 'answer').json.data.id;
  ids.remote = ok(await a('POST', '/api/v1/remote-apply/requests', { url: 'https://example.com/jobs/ada-remote' }), 'remote apply').json.data.id;
  ids.token = ok(await a('POST', '/api/v1/api-tokens', { name: 'Ada laptop', scopes: ['applications:read'] }), 'api token').json.data.id;
  // A match-coach suggestion for Ada's search (the coach creates these in the worker).
  const coachDb = new DatabaseSync(api.dbPath);
  const owner = coachDb.prepare('SELECT user_id AS userId, tenant_id AS tenantId FROM saved_searches WHERE id = ?').get(ids.search) as { userId: string; tenantId: string };
  ids.suggestion = '0e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  coachDb.prepare(`INSERT INTO match_suggestions (id, user_id, tenant_id, saved_search_id, kind, change_json, expected_matches, created_at) VALUES (?, ?, ?, ?, 'LOWER_MINIMUM', '{"minScore":6}', 3, ?)`)
    .run(ids.suggestion, owner.userId, owner.tenantId, ids.search, new Date().toISOString());
  coachDb.close();
  for (const [name, value] of Object.entries(ids)) assert.ok(value, `${name} id`);

  // Everything except the export's own timestamp.
  const snapshot = async (label: string) => { const { exportedAt: _, ...data } = JSON.parse(ok(await a('GET', '/api/v1/account/export'), label).text); return data; };
  const before = await snapshot('export before');
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (match, key: string) => ids[key] ?? match);
  const leaks: string[] = [];
  for (const [method, path, body] of ROUTES) {
    const target = fill(path);
    assert.ok(!/\{\w+\}/.test(target), `no id for ${path}`);
    const result = await b(method, target, body === undefined ? undefined : JSON.parse(fill(JSON.stringify(body))));
    if (result.status < 300) leaks.push(`${method} ${path} → ${result.status}`);
    if (result.text.includes('ada.private@example.com') || result.text.includes('Ada private')) leaks.push(`${method} ${path} returned Ada's data`);
  }
  assert.deepEqual(leaks, [], 'Ben reached Ada\'s data');

  // Ben's own lists don't include Ada's things.
  for (const path of ['/api/v1/candidate-profiles', '/api/v1/profile/cv', '/api/v1/profile/facts', '/api/v1/materials', '/api/v1/applications', '/api/v1/jobs/saved',
    '/api/v1/saved-searches', '/api/v1/search-chats', '/api/v1/search-memory', '/api/v1/application-answers', '/api/v1/remote-apply/requests', '/api/v1/api-tokens']) {
    const list = await b('GET', path);
    for (const id of Object.values(ids)) assert.ok(!list.text.includes(id), `${path} lists Ada's ${id}`);
  }
  assert.deepEqual(await snapshot('export after'), before, 'Ada\'s data changed while Ben was probing');
});
