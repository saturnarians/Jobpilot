/** Agents act for a user only when the server, the admins and the user allow it; each run is recorded as agent + user. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PipelineService } from '../packages/scoring/src/pipeline-service.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { signUp, startApi } from './support/start-api.ts';

test('switches at each level stop the agent for the right people', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const cookies = { admin: await signUp(api.base, 'admin@example.com'), ada: await signUp(api.base, 'ada@example.com'), ben: await signUp(api.base, 'ben@example.com'), peer: await signUp(api.base, 'peer@example.com') };
  const db = new DatabaseSync(api.dbPath);
  t.after(() => db.close());
  db.exec("PRAGMA busy_timeout = 5000; UPDATE users SET role = 'ADMIN' WHERE email IN ('admin@example.com', 'peer@example.com')");
  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  for (const cookie of [cookies.ada, cookies.ben]) assert.equal((await call(cookie, 'POST', '/api/v1/saved-searches', { name: 'Backend', query: 'backend' })).status, 201);
  // Ada and Ben each have a match whose search prepares and fills automatically: one to prepare, one ready to fill.
  const now = new Date().toISOString();
  db.exec(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at) VALUES ('s','S','https://feed.example/j','Test','S','["feed.example"]',1,'${now}','${now}');
    UPDATE saved_searches SET auto_prepare = 1, auto_fill = 1`);
  db.prepare(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
    VALUES ('job-1','s','1','Backend Engineer','Acme','Remote','REMOTE','TypeScript','https://jobs.example/1','https://jobs.example/1',?,?,?,'h',1)`).run(now, now, now);
  const emailOf = (userId: string) => (db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string }).email.split('@')[0];

  const store = new SqliteStore(api.dbPath);
  t.after(() => store.close());
  const scoring = new ScoringService(store, {} as never);
  const due = async () => (await scoring.usersDue(0)).map((user) => emailOf(user.userId)).sort();
  assert.deepEqual(await due(), ['ada', 'ben'], 'on by default');

  // The user's own switch.
  assert.equal((await call(cookies.ada, 'PUT', '/api/v1/agents/scorer', { enabled: false })).data[0].enabled, false);
  assert.deepEqual(await due(), ['ben']);
  // An admin's block for one user; the user cannot lift it.
  assert.equal((await call(cookies.ada, 'PUT', '/api/v1/admin/agents/scorer/users', { email: 'ben@example.com', allowed: false })).status, 403);
  assert.equal((await call(cookies.admin, 'PUT', '/api/v1/admin/agents/scorer/users', { email: 'ben@example.com', allowed: false })).data[0].usersBlocked, 1);
  await call(cookies.ben, 'PUT', '/api/v1/agents/scorer', { enabled: true });
  assert.deepEqual(await due(), []);
  assert.equal((await call(cookies.ben, 'GET', '/api/v1/agents')).data[0].allowed, false);
  await call(cookies.admin, 'PUT', '/api/v1/admin/agents/scorer/users', { email: 'ben@example.com', allowed: true });
  await call(cookies.ada, 'PUT', '/api/v1/agents/scorer', { enabled: true });
  // The server switch.
  assert.equal((await call(cookies.ada, 'PUT', '/api/v1/admin/agents/scorer', { enabled: false })).status, 403);
  await call(cookies.admin, 'PUT', '/api/v1/admin/agents/scorer', { enabled: false });
  assert.deepEqual(await due(), []);
  await call(cookies.admin, 'PUT', '/api/v1/admin/agents/scorer', { enabled: true });
  assert.deepEqual(await due(), ['ada', 'ben']);
  // Admins cannot switch agents for someone of their own rank, and bad input is refused.
  assert.equal((await call(cookies.admin, 'PUT', '/api/v1/admin/agents/scorer/users', { email: 'peer@example.com', allowed: false })).status, 403);
  assert.equal((await call(cookies.ada, 'PUT', '/api/v1/agents/nope', { enabled: false })).status, 404);
  assert.equal((await call(cookies.ada, 'PUT', '/api/v1/agents/scorer', { enabled: 'no' })).status, 400);

  // Preparer and filler, through the real pipeline.
  const owners = db.prepare("SELECT s.id AS searchId, u.id AS userId, u.tenant_id AS tenantId FROM saved_searches s JOIN users u ON u.id = s.user_id ORDER BY u.email").all() as Array<{ searchId: string; userId: string; tenantId: string }>;
  const columns = (db.prepare('PRAGMA table_info(application_queue)').all() as Array<{ name: string }>).map((column) => column.name);
  for (const owner of owners) {
    const values: Record<string, string | number> = { id: `q-${owner.userId}`, user_id: owner.userId, tenant_id: owner.tenantId, job_id: 'job-1', saved_search_id: owner.searchId, score: 8, status: 'QUEUED', created_at: now, updated_at: now };
    const names = Object.keys(values).filter((name) => columns.includes(name));
    db.prepare(`INSERT INTO application_queue (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((name) => values[name]));
  }
  const prepared: string[] = [];
  const filled: string[] = [];
  const pipeline = new PipelineService(store, { caps: { preparePerDay: 5, fillPerDay: 5, submitPerDay: 5 }, scoring: { counts: async () => ({}), markPreparing: async () => {} } as never,
    prepare: async (userId) => { prepared.push(emailOf(userId)); return { sessionId: 'x' }; }, fill: async ({ userId }) => { filled.push(emailOf(userId)); return { reason: 'UNSUPPORTED' }; } });
  await call(cookies.ada, 'PUT', '/api/v1/agents/preparer', { enabled: false });
  assert.deepEqual((await pipeline.usersWithWork()).map((user) => emailOf(user.userId)), ['ben']);
  for (const owner of owners) await pipeline.advance(owner.userId, owner.tenantId);
  assert.deepEqual(prepared, ['ben'], 'advance refuses too, not only the work list');

  // The filler, the same way: both have a job ready to fill, Ben has turned the filler off.
  db.exec("PRAGMA foreign_keys = OFF; UPDATE application_queue SET status = 'READY', session_id = 'x', fill_state = NULL; UPDATE saved_searches SET candidate_profile_id = 'p'");
  await call(cookies.ben, 'PUT', '/api/v1/agents/filler', { enabled: false });
  assert.deepEqual((await pipeline.usersWithWork()).map((user) => emailOf(user.userId)), ['ada']);
  for (const owner of owners) await pipeline.advance(owner.userId, owner.tenantId);
  assert.deepEqual(filled, ['ada']);

  // The run is recorded for Ben, by that agent, and shown to him only.
  const agent = async (cookie: string) => (await call(cookie, 'GET', '/api/v1/agents')).data.find((item: { id: string }) => item.id === 'preparer');
  assert.equal((await agent(cookies.ben)).lastRun.summary, 'Started preparing 1 job');
  assert.equal((await agent(cookies.ada)).lastRun, null);
  const audit = (await call(cookies.admin, 'GET', '/api/v1/admin/audit-log')).data.map((entry: { action: string }) => entry.action);
  assert.deepEqual([...new Set(audit)].sort(), ['agent.server.set', 'agent.user.set']);
});
