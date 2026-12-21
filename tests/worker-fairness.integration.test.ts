/** One user's slow AI, failing data, spent limits or big batch must not hold up the other users. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { DatabaseCallBudget } from '../packages/persistence/src/ai-call-budget.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { PipelineService } from '../packages/scoring/src/pipeline-service.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';

const NOW = new Date().toISOString();

async function setup(t: { after(fn: () => void): void }, names: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-fairness-'));
  const path = join(directory, 'db.sqlite');
  const store = new SqliteStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const auth = new AuthService(store);
  const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes: new ResumeService(store), generation: null, aiPerUserPerDay: 0 });
  const users: Array<{ name: string; userId: string; tenantId: string; searchId: string }> = [];
  for (const name of names) {
    const { userId, tenantId } = await auth.register(`${name}@example.com`, 'correct horse battery staple');
    await new ResumeService(store).put(userId, tenantId, { basics: { label: 'Backend Engineer' }, skills: [{ name: 'TypeScript' }, { name: `marker${name}` }] });
    const search = await scoring.createSearch(userId, tenantId, { name: 'Backend', query: 'backend', minScore: 5 });
    users.push({ name, userId, tenantId, searchId: search.id });
  }
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://feed.example/j','Test','S','["feed.example"]',1,$1,$1)`, [NOW]);
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
    VALUES ('job-1','s','1','Backend Engineer','Acme','Remote','REMOTE','TypeScript backend','https://jobs.example/1','https://jobs.example/1',$1,$1,$1,'h',1)`, [NOW]);
  return { path, store, users };
}

test('a slow model answer or a failing account for one user does not hold up the next', async (t) => {
  const { path, store, users: [broken, slow, quick] } = await setup(t, ['broken', 'slow', 'quick']);
  // The worker takes the longest-waiting user first: broken, then slow, then quick.
  for (const [index, user] of [broken, slow, quick].entries()) await store.execute('UPDATE saved_searches SET last_run_at = $1 WHERE user_id = $2', [`2020-01-0${index + 1}T00:00:00.000Z`, user.userId]);
  await store.execute(`CREATE TRIGGER broken_scores BEFORE INSERT ON job_scores WHEN NEW.user_id = '${broken.userId}' BEGIN SELECT RAISE(ABORT, 'broken account'); END`);

  const held: ServerResponse[] = [];
  const model = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (body.includes('markerslow')) { held.push(response); return; } // never answered
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"score":9,"reasons":["Fits"],"missing":[]}' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], { stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'test', JOBPILOT_DB_PATH: path, JOBPILOT_WORKER_POLL_MS: '100', JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_MODEL: 'fake', JOBPILOT_LLM_API_KEY: '',
      JOBPILOT_LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, JOBPILOT_LLM_TIMEOUT_MS: '60000' } });
  t.after(() => { worker.kill('SIGKILL'); model.closeAllConnections(); model.close(); });

  const scored = (userId: string) => store.queryOne<{ method: string }>('SELECT method FROM job_scores WHERE user_id = $1', [userId]);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !(held.length && await scored(quick.userId))) await delay(100);
  assert.equal(held.length, 1, 'the slow user is still waiting for one answer, and is not scored twice at once');
  assert.equal((await scored(quick.userId))?.method, 'AI', 'the quick user was scored meanwhile');
  assert.equal(await scored(slow.userId), undefined);
});

test('users at their daily limit do not keep the pipeline from reaching the others', async (t) => {
  const names = Array.from({ length: 25 }, (_, index) => `u${index}`);
  const { store, users } = await setup(t, names);
  await store.execute('UPDATE saved_searches SET auto_prepare = 1');
  for (const [index, user] of users.entries()) {
    await store.execute(`INSERT INTO application_queue (id,user_id,tenant_id,job_id,saved_search_id,status,score,created_at,updated_at) VALUES ($1,$2,$3,'job-1',$4,'QUEUED',8,$5,$5)`,
      [`q${index}`, user.userId, user.tenantId, user.searchId, `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`]);
  }
  const pipeline = new PipelineService(store, { caps: { preparePerDay: 0, fillPerDay: 0, submitPerDay: 0 }, scoring: { counts: async () => ({}) } as never, prepare: async () => ({ sessionId: 'x' }), fill: async () => ({ reason: 'ERROR' }) });
  assert.equal((await pipeline.usersWithWork()).length, 25);
});

test('page reading alternates between users, so a big batch does not go first', async (t) => {
  const { store, users: [batch, single] } = await setup(t, ['batch', 'single']);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read: string[] = [];
  const service = new InstantApplyService(store, { validateUrl: async (url) => new URL(url), extract: async (url) => { read.push(url); await gate; throw new Error('stop here'); } });
  for (let index = 0; index < 3; index++) await service.createIntake(batch.userId, batch.tenantId, `https://jobs.example/batch-${index}`, `batch-key-${index}`, '1');
  await service.createIntake(single.userId, single.tenantId, 'https://jobs.example/single', 'single-key-0', '1');
  const first = service.processOne('w:0');
  while (!read.length) await delay(5);
  const second = service.processOne('w:1');
  while (read.length < 2) await delay(5);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(read.map((url) => url.split('/').pop()), ['batch-0', 'single']);
});

test('the whole pipeline with AI on: one user\'s spent share leaves the others scored, queued and prepared', async (t) => {
  const { path, store, users: [heavy, light] } = await setup(t, ['heavy', 'light']);
  await store.execute("UPDATE saved_searches SET auto_prepare = 1, query = 'backend'");
  await store.execute("UPDATE jobs SET apply_url = 'https://example.com/jobs/1', source_url = 'https://example.com/jobs/1'");
  // The API already used heavy's whole share today, in another process.
  const limits = { limit: 10, perUserLimit: 2 };
  const budget = new DatabaseCallBudget(store, limits);
  for (let call = 0; call < 2; call++) assert.equal(await budget.consume({ purpose: 'DRAFTING', userId: heavy.userId }), 'OK');
  const model = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"score":9,"reasons":["Fits"],"missing":[]}' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts', '--once'], { stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'test', JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_DB_PATH: path, JOBPILOT_WORKER_POLL_MS: '100', JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_MODEL: 'fake', JOBPILOT_LLM_API_KEY: '',
      JOBPILOT_LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, JOBPILOT_LLM_DAILY_CALL_LIMIT: '10', JOBPILOT_LLM_DAILY_CALLS_PER_USER: '2' } });
  t.after(() => { worker.kill('SIGKILL'); model.closeAllConnections(); model.close(); });
  assert.equal(await new Promise((resolve) => worker.once('exit', resolve)), 0);

  const method = async (userId: string) => (await store.queryOne<{ method: string }>('SELECT method FROM job_scores WHERE user_id = $1', [userId]))?.method;
  assert.deepEqual([await method(heavy.userId), await method(light.userId)], ['RULES', 'AI'], 'the worker sees what the API used');
  const queue = await store.query<{ userId: string; status: string; page: string }>(`SELECT q.user_id AS "userId", q.status, s.status AS page FROM application_queue q JOIN instant_apply_sessions s ON s.id = q.session_id`);
  assert.deepEqual(queue.map((row) => [row.userId, row.page]), [[light.userId, 'EXTRACTED']]);
  const usage = await budget.usage();
  assert.deepEqual([usage.used, usage.usersAtLimit, usage.byPurpose], [3, 1, { DRAFTING: 2, SCORING: 1 }]);
});
