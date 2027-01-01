import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { AnswerCache, answerCacheDays } from '../packages/generation/src/answer-cache.ts';
import { DailyCallBudget, type GenerationRequest, type GeneratorConfig } from '../packages/generation/src/text-generation.ts';
import { createPageJudge } from '../packages/extraction/src/page-kind.ts';
import { createAiFieldMapper } from '../packages/browser-prefill/src/ai-field-map.ts';

const request = (purpose: GenerationRequest['purpose'], userContent = 'same question'): GenerationRequest =>
  ({ purpose, promptVersion: 'v1', systemInstruction: 'sys', userContent, responseSchema: { type: 'OBJECT' }, maxOutputTokens: 10 });

function counting(answer: string, waitMs = 0): { ask: () => Promise<string>; calls: () => number } {
  let calls = 0;
  return { ask: async () => { calls++; await delay(waitMs); return answer; }, calls: () => calls };
}

test('the same question to the same model is answered once; a new model, prompt or purpose asks again', async () => {
  const store = new SqliteStore(':memory:');
  const cache = new AnswerCache(store);
  const model = counting('{"kind":"JOB"}');
  assert.equal((await cache.answer({ request: request('PAGE_KIND'), model: 'm1', userId: null, ask: model.ask })).from, 'call');
  const again = await cache.answer({ request: request('PAGE_KIND'), model: 'm1', userId: null, ask: model.ask });
  assert.deepEqual(again, { text: '{"kind":"JOB"}', from: 'cache' });
  await cache.answer({ request: request('PAGE_KIND'), model: 'm2', userId: null, ask: model.ask });
  await cache.answer({ request: { ...request('PAGE_KIND'), promptVersion: 'v2' }, model: 'm1', userId: null, ask: model.ask });
  await cache.answer({ request: request('PAGE_KIND', 'another page'), model: 'm1', userId: null, ask: model.ask });
  assert.equal(model.calls(), 4);
  assert.deepEqual(cache.stats, { hits: 1, sharedCalls: 0, calls: 4 });
});

test('shared answers are shared across users; job fit stays per user; drafts are never cached', async () => {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const ada = (await auth.register('ada-cache@example.com', 'correct horse battery staple')).userId;
  const bo = (await auth.register('bo-cache@example.com', 'correct horse battery staple')).userId;
  const cache = new AnswerCache(store);
  const model = counting('{"score":7,"reasons":[],"missing":[]}');
  await cache.answer({ request: request('FIELD_MAP'), model: 'm', userId: ada, ask: model.ask });
  assert.equal((await cache.answer({ request: request('FIELD_MAP'), model: 'm', userId: bo, ask: model.ask })).from, 'cache', 'same form labels and fact names');
  await cache.answer({ request: request('JOB_FIT'), model: 'm', userId: ada, ask: model.ask });
  assert.equal((await cache.answer({ request: request('JOB_FIT'), model: 'm', userId: bo, ask: model.ask })).from, 'call', 'never another user\'s fit');
  assert.equal((await cache.answer({ request: request('JOB_FIT'), model: 'm', userId: ada, ask: model.ask })).from, 'cache');
  assert.equal((await cache.answer({ request: request('JOB_FIT'), model: 'm', userId: null, ask: model.ask })).from, 'no-cache', 'no user, no per-user cache');
  for (let i = 0; i < 2; i++) assert.equal((await cache.answer({ request: request('COVER_LETTER'), model: 'm', userId: ada, ask: model.ask })).from, 'no-cache');
  assert.equal(model.calls(), 6);
  const rows = await store.query<{ purpose: string; userId: string | null }>('SELECT purpose, user_id AS "userId" FROM ai_answer_cache ORDER BY purpose, user_id');
  assert.deepEqual(rows.map((row) => `${row.purpose} ${row.userId === null ? 'shared' : row.userId === ada ? 'ada' : 'bo'}`).sort(), ['FIELD_MAP shared', 'JOB_FIT ada', 'JOB_FIT bo']);
  assert.ok(!(await store.query<{ answer: string }>('SELECT * FROM ai_answer_cache')).some((row) => JSON.stringify(row).includes('same question')), 'the question itself is not stored');
  // Deleting a user removes their answers (the account deletion service deletes by user_id; the foreign key cascades too).
  await store.execute('DELETE FROM users WHERE id = $1', [bo]);
  assert.equal((await store.query('SELECT 1 FROM ai_answer_cache WHERE user_id = $1', [bo])).length, 0);
});

test('identical questions at the same time share one call; failures, refusals and bad answers are not remembered', async () => {
  const store = new SqliteStore(':memory:');
  const cache = new AnswerCache(store);
  const slow = counting('{"kind":"JOB"}', 50);
  const answers = await Promise.all(Array.from({ length: 10 }, () => cache.answer({ request: request('PAGE_KIND'), model: 'm', userId: null, ask: slow.ask })));
  assert.equal(slow.calls(), 1);
  assert.deepEqual([...new Set(answers.map((answer) => answer.from))].sort(), ['call', 'shared-call']);
  assert.ok(answers.every((answer) => answer.text === '{"kind":"JOB"}'));

  let asked = 0;
  const other = request('PAGE_KIND', 'page two');
  assert.equal((await cache.answer({ request: other, model: 'm', userId: null, ask: async () => { asked++; return null; } })).text, null, 'out of budget');
  await assert.rejects(cache.answer({ request: other, model: 'm', userId: null, ask: async () => { asked++; throw new Error('provider down'); } }));
  await cache.answer({ request: other, model: 'm', userId: null, ask: async () => { asked++; return 'not json'; }, check: (text) => { JSON.parse(text); } });
  await cache.answer({ request: other, model: 'm', userId: null, ask: async () => { asked++; return '{"kind":"OTHER"}'; }, check: (text) => { JSON.parse(text); } });
  assert.equal(asked, 4, 'each failure asked again');
  assert.equal((await cache.answer({ request: other, model: 'm', userId: null, ask: async () => 'unused' })).text, '{"kind":"OTHER"}');
});

test('answers expire, and expired ones are purged', async () => {
  const store = new SqliteStore(':memory:');
  let now = new Date('2027-01-01T00:00:00Z');
  const cache = new AnswerCache(store, { ttlDays: 30, now: () => now });
  const model = counting('{"kind":"JOB"}');
  await cache.answer({ request: request('PAGE_KIND'), model: 'm', userId: null, ask: model.ask });
  now = new Date('2027-01-30T00:00:00Z');
  assert.equal((await cache.answer({ request: request('PAGE_KIND'), model: 'm', userId: null, ask: model.ask })).from, 'cache');
  now = new Date('2027-02-01T00:00:00Z');
  assert.equal(await cache.purgeExpired(), 1);
  assert.equal((await cache.answer({ request: request('PAGE_KIND'), model: 'm', userId: null, ask: model.ask })).from, 'call');
  assert.equal(answerCacheDays({}), 30);
  assert.throws(() => answerCacheDays({ JOBPILOT_AI_CACHE_DAYS: '0' }), /1 to 365/);
});

function model(reply: string, calls: { count: number }, limit = 100): GeneratorConfig {
  return { budget: new DailyCallBudget(limit), timeoutMs: 5_000,
    generator: { model: 'stand-in', generate: async () => { calls.count++; return { text: reply, model: 'stand-in', inputTokens: 1, outputTokens: 1 }; } } };
}

test('a job link pasted by 50 people is judged once, and costs one call of budget', async () => {
  const store = new SqliteStore(':memory:');
  const calls = { count: 0 };
  const config = model('{"kind":"JOB"}', calls, 3);
  const judge = createPageJudge(config, new AnswerCache(store))!;
  const page = { title: 'Backend Engineer', url: 'https://jobs.example.com/1', text: 'Apply now' };
  const kinds = await Promise.all(Array.from({ length: 50 }, () => judge(page)));
  assert.ok(kinds.every((kind) => kind === 'JOB'));
  assert.equal(calls.count, 1);
  assert.equal(await config.budget.consume({ purpose: 'PAGE_CHECK', userId: null }), 'OK', 'two of the three calls are still left');
  assert.equal(await config.budget.consume({ purpose: 'PAGE_CHECK', userId: null }), 'OK');
});

test('a form met by many applicants with the same fact names is mapped once, across processes', async () => {
  const store = new SqliteStore(':memory:');
  const calls = { count: 0 };
  const config = model('{"mappings":[{"field":0,"fact":"phone"}]}', calls);
  const fields = [{ index: 0, kind: 'text', label: 'Phone number' }] as Parameters<NonNullable<ReturnType<typeof createAiFieldMapper>>>[0];
  // Two mappers over one database: like two browser worker processes.
  const first = createAiFieldMapper(config, new AnswerCache(store))!, second = createAiFieldMapper(config, new AnswerCache(store))!;
  for (const user of ['u1', 'u2', 'u3']) assert.deepEqual(await first(fields, ['phone', 'email'], user), [{ index: 0, key: 'phone' }]);
  assert.deepEqual(await second(fields, ['phone', 'email'], 'u4'), [{ index: 0, key: 'phone' }]);
  assert.equal(calls.count, 1);
  await second(fields, ['phone'], 'u5');
  assert.equal(calls.count, 2, 'different fact names: a different question');
});

test('scoring: a posting changed only past the part the model reads is re-scored from the cache, at no cost', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ResumeService } = await import('../packages/resume/src/resume-service.ts');
  const { ApiPersistence } = await import('../packages/persistence/src/api-persistence.ts');
  const { ScoringService } = await import('../packages/scoring/src/scoring-service.ts');
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-cache-')), 'db.sqlite'));
  const { userId } = await new AuthService(store).register('fit-cache@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const resumes = new ResumeService(store);
  await resumes.put(userId, tenantId, { basics: { name: 'Ada', label: 'Backend Engineer', location: { countryCode: 'NG' } }, skills: [{ name: 'TypeScript', keywords: ['Node.js'] }] });
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://example.com/feed','Public API','https://example.com/terms',$1,'S','["example.com"]',1,$1,$1)`, [now]);
  const long = 'Backend Engineer building TypeScript and Node.js services. '.repeat(120); // past the 6,000 characters the model reads
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
    VALUES ('j1','s','j1','Backend Engineer','Paystack','Remote - Nigeria','REMOTE',$1,'https://example.com/j1','https://example.com/j1',$2,$2,$2,'h1','j1',0)`, [long, now]);
  const calls = { count: 0 };
  const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: model('{"score":8,"reasons":["Node.js"],"missing":[]}', calls),
    aiPerUserPerDay: 50, answerCache: new AnswerCache(store) });
  await scoring.createSearch(userId, tenantId, { name: 'Backend', query: 'backend', minScore: 1 });
  const first = await scoring.runPass(userId, tenantId);
  assert.deepEqual([first.aiScored, first.aiReused, calls.count], [1, 0, 1]);
  // The collector sees a small edit at the very end of the description: the stored score is stale, the question is not.
  await store.execute("UPDATE jobs SET description = description || ' Equal opportunity employer.' WHERE id = 'j1'");
  const second = await scoring.runPass(userId, tenantId);
  assert.deepEqual([second.aiScored, second.aiReused, calls.count], [1, 1, 1], 'answered from the cache: no new call');
  const stored = await store.queryOne<{ method: string; score: number }>("SELECT method, score FROM job_scores WHERE job_id = 'j1'");
  assert.deepEqual(stored, { method: 'AI', score: 8 });
  store.close();
});
