import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { signUp, startApi } from './support/start-api.ts';

test('the collector may add job columns before the API upgrades (019 and 024 are order-safe)', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jobpilot-order-')), 'db.sqlite');
  new SqliteStore(path).close(); // an existing install
  const raw = new DatabaseSync(path);
  // Simulate an older API (no 019/024 recorded) whose database a newer collector already upgraded.
  raw.exec(`DELETE FROM schema_migrations WHERE version IN (19, 24)`);
  for (const column of ['pay_min', 'pay_max', 'pay_currency', 'pay_period', 'pay_source']) {
    try { raw.exec(`ALTER TABLE jobs DROP COLUMN ${column}`); } catch { /* column may not exist */ }
  }
  raw.exec(`ALTER TABLE jobs ADD COLUMN pay_min REAL`); // the collector got there first
  raw.close();
  const store = new SqliteStore(path); // must not fail with "duplicate column"
  const columns = (new DatabaseSync(path).prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>).map((row) => row.name);
  for (const column of ['dedupe_key', 'dedupe_rank', 'pay_min', 'pay_max', 'pay_currency', 'pay_period', 'pay_source']) assert.ok(columns.includes(column), column);
  store.close();
});

test('job cards: pay as published, fit for signed-in users, "score these with AI" within the cap', async (t) => {
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '' });
  t.after(() => api.stop());
  const store = new SqliteStore(api.dbPath);
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('lever-acme','Acme','https://example.com/feed','Public API','https://example.com/terms',$1,'Acme','["example.com"]',1,$1,$1)`, [now]);
  const job = (id: string, title: string, description: string, pay: unknown[]) => store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,
      posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank,pay_min,pay_max,pay_currency,pay_period,pay_source)
    VALUES ($1,'lever-acme',$1,$2,'Acme','Remote','REMOTE',$3,'https://example.com/a/' || $1,'https://example.com/j/' || $1,$4,$4,$4,$1,$1,0,$5,$6,$7,$8,$9)`,
    [id, title, description, now, ...pay]);
  await job('backend', 'Backend Engineer', 'TypeScript and PostgreSQL.', [120000, 150000, 'USD', 'YEAR', 'STRUCTURED']);
  await job('sales', 'Account Executive', 'Base salary $90,000 - $110,000 per year.', [90000, 110000, 'USD', 'YEAR', 'TEXT']);
  await job('nopay', 'Designer', 'Figma.', [null, null, null, null, null]);
  store.close();

  // Signed out: pay is public posting data; no fit.
  const anonymous = await (await fetch(`${api.base}/api/v1/jobs?limit=10`)).json();
  if (anonymous.data) {
    assert.equal(anonymous.fitStatus, 'SIGNED_OUT');
    assert.equal(anonymous.aiToday, undefined, 'no AI standing for signed-out visitors');
    assert.equal(anonymous.data.find((row: { id: string }) => row.id === 'backend').payMax, 150000);
  }

  const cookie = await signUp(api.base, 'cards@example.com');
  const headers = { cookie, origin: api.base, 'content-type': 'application/json' };
  const noResume = await (await fetch(`${api.base}/api/v1/jobs?limit=10`, { headers: { cookie } })).json();
  assert.equal(noResume.fitStatus, 'NO_PROFILE');

  await fetch(`${api.base}/api/v1/resume`, { method: 'PUT', headers, body: JSON.stringify({ expectedVersion: 0, resume: { basics: { name: 'C', label: 'Backend Engineer' }, skills: [{ name: 'TypeScript', keywords: ['PostgreSQL'] }] } }) });
  const listed = await (await fetch(`${api.base}/api/v1/jobs?limit=10`, { headers: { cookie } })).json();
  assert.equal(listed.fitStatus, 'OK');
  assert.equal(listed.aiToday, 'OFF', 'no model configured');
  const by = (id: string) => listed.data.find((row: { id: string }) => row.id === id);
  assert.deepEqual([by('backend').payMin, by('backend').payCurrency, by('backend').payPeriod, by('backend').paySource], [120000, 'USD', 'YEAR', 'STRUCTURED']);
  assert.equal(by('sales').paySource, 'TEXT');
  assert.equal(by('nopay').payMin, null);
  assert.equal(by('backend').fit.method, 'RULES', 'an estimate until scored');
  assert.ok(by('backend').fit.score > by('sales').fit.score);

  // No model configured here: "score these" stores rules scores and says nothing was AI-scored.
  assert.equal((await fetch(`${api.base}/api/v1/recommendations/score`, { method: 'POST', headers, body: JSON.stringify({ jobIds: [] }) })).status, 400);
  const scored = (await (await fetch(`${api.base}/api/v1/recommendations/score`, { method: 'POST', headers, body: JSON.stringify({ jobIds: ['backend', 'sales', 'missing'] }) })).json()).data;
  assert.equal(scored.jobs, 3);
  assert.equal(scored.aiScored, 0);
  assert.deepEqual(Object.keys(scored.scores).sort(), ['backend', 'sales'], 'unknown ids are ignored');
  assert.match(await (await fetch(`${api.base}/jobs`)).text(), /Score these with AI/);
});

test('lists tell signed-in users when AI is paused for the day', async (t) => {
  // A local model with a daily limit of 0: the budget answers before any model is called.
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: 'ollama', JOBPILOT_LLM_MODEL: 'test-model', JOBPILOT_LLM_DAILY_CALL_LIMIT: '0' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'paused@example.com');
  const jobs = await (await fetch(`${api.base}/api/v1/jobs?limit=5`, { headers: { cookie } })).json();
  assert.equal(jobs.aiToday, 'DAILY_LIMIT');
  const recommendations = await (await fetch(`${api.base}/api/v1/recommendations`, { headers: { cookie } })).json();
  assert.equal(recommendations.aiToday, 'DAILY_LIMIT');
});
