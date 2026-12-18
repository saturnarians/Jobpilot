import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { signUp, startApi } from './support/start-api.ts';

test('accuracy API: review a fill, see your own numbers; the operator view is admin-only', async (t) => {
  const api = await startApi({ JOBPILOT_ADMIN_TOKEN: 'a'.repeat(40) });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'rev@example.com');
  const headers = { cookie, origin: api.base, 'content-type': 'application/json' };

  const store = new SqliteStore(api.dbPath);
  const user = (await store.queryOne<{ id: string; tenantId: string }>(`SELECT id, tenant_id AS "tenantId" FROM users WHERE email = 'rev@example.com'`))!;
  const sessionId = randomUUID();
  const runId = randomUUID();
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b','jobs.ashbyhq.com','1',$4,'EXTRACTED',$4,$4)`, [sessionId, user.id, user.tenantId, now]);
  const fields = [{ label: 'Name', kind: 'text', required: true, status: 'PLANNED', filled: true, verified: true, locatedByAi: true, source: { type: 'FACT', key: 'full name' }, reason: '' },
    { label: 'Email', kind: 'email', required: true, status: 'PLANNED', filled: true, verified: true, locatedByAi: false, source: { type: 'FACT', key: 'email' }, reason: '' }];
  await store.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,consent_scope,consented_at,status,report_json,created_at,updated_at)
    VALUES($1,$2,$3,$4,$1,'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/application','ashby-rehearsal','PREFILL_REHEARSAL_NO_SUBMIT',$5,'READY_FOR_REVIEW',$6,$5,$5)`,
    [runId, sessionId, user.id, user.tenantId, now, JSON.stringify(fields)]);
  store.close();

  const reviewPath = `/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals/${runId}/review`;
  assert.equal((await fetch(`${api.base}${reviewPath}`, { method: 'PUT', headers, body: JSON.stringify({ wrongFields: [5] }) })).status, 400);
  const saved = await fetch(`${api.base}${reviewPath}`, { method: 'PUT', headers, body: JSON.stringify({ wrongFields: [0] }) });
  assert.equal(saved.status, 200);
  const latest = await (await fetch(`${api.base}/api/v1/instant-apply/sessions/${sessionId}/prefill-rehearsals`, { headers: { cookie } })).json();
  assert.deepEqual(latest.data.review.wrongFields, [0]);

  const mine = (await (await fetch(`${api.base}/api/v1/accuracy`, { headers: { cookie } })).json()).data;
  assert.deepEqual([mine.total.runs, mine.total.reviewedRuns, mine.total.accuracy, mine.total.aiAccuracy], [1, 1, 0.5, 0]);
  assert.equal(mine.byPortal[0].name, 'ashby');

  const other = await signUp(api.base, 'nosy@example.com');
  assert.equal((await (await fetch(`${api.base}/api/v1/accuracy`, { headers: { cookie: other } })).json()).data.total.runs, 0, 'nobody else sees your numbers');
  assert.equal((await fetch(`${api.base}${reviewPath}`, { method: 'PUT', headers: { ...headers, cookie: other }, body: JSON.stringify({ wrongFields: [] }) })).status, 404);
  assert.equal((await fetch(`${api.base}/api/v1/admin/accuracy`, { headers: { cookie } })).status, 403);
  const ops = await fetch(`${api.base}/api/v1/admin/accuracy`, { headers: { cookie: other, 'x-admin-token': 'a'.repeat(40) } });
  assert.equal(ops.status, 200);
  const body = await ops.json();
  assert.equal(body.data.total.runs, 1);
  assert.ok(!JSON.stringify(body).includes(user.id));
  assert.match(await (await fetch(`${api.base}/form-fills`)).text(), /Form-fill accuracy/);
});
