import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';

async function setup() {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-dedupe-')), 'db.sqlite'));
  const now = new Date().toISOString();
  for (const id of ['greenhouse-acme', 'himalayas', 'arbeitnow']) {
    await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES ($1,$1,'https://example.com/feed','Public API','https://example.com/terms',$2,$1,'["example.com"]',1,$2,$2)`, [id, now]);
  }
  const job = (id: string, source: string, title: string, location: string, rank: number, key = `acme|${title.toLowerCase()}`) => store.execute(
    `INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
     VALUES ($1,$2,$1,$3,'Acme',$4,'REMOTE','https://example.com/a','https://example.com/s',$5,$5,$5,$1,$6,$7)`, [id, source, title, location, now, key, rank]);
  await job('employer-1', 'greenhouse-acme', 'Backend Engineer', 'Remote - US', 0);
  await job('himalayas-1', 'himalayas', 'Backend Engineer', 'Nigeria, Kenya', 1);
  await job('arbeitnow-1', 'arbeitnow', 'Backend Engineer', 'Berlin', 1);
  await job('employer-2', 'greenhouse-acme', 'Data Engineer', 'Lagos', 0);
  await job('employer-3', 'greenhouse-acme', 'Data Engineer', 'Berlin', 0);   // same title, same source: a second real opening
  await job('legacy', 'himalayas', 'Designer', 'Anywhere', 1, null as unknown as string); // collected before dedupe keys existed
  return { store, persistence: new ApiPersistence(store) };
}

const search = (filters: Partial<{ query: string; location: string; workMode: string }> = {}) => ({ query: '', location: '', workMode: '', limit: 50, offset: 0, ...filters });
const ids = (rows: Record<string, unknown>[]) => rows.map((row) => row.id).sort();

test('the employer board wins over aggregators listing the same opening', async () => {
  const { store, persistence } = await setup();
  const result = await persistence.listJobs(search());
  assert.deepEqual(ids(result.rows), ['employer-1', 'employer-2', 'employer-3', 'legacy']);
  assert.equal(result.total, 4, 'the count matches what is shown');
  store.close();
});

test('a duplicate is only hidden when the preferred copy also matches the search', async () => {
  const { store, persistence } = await setup();
  // Only the Himalayas copy says "Nigeria"; it must not vanish because the employer copy says "Remote - US".
  assert.deepEqual(ids((await persistence.listJobs(search({ location: 'nigeria', query: 'backend' }))).rows), ['himalayas-1']);
  // Between two aggregators, the tie goes to the lower source id, deterministically.
  assert.deepEqual(ids((await persistence.listJobs(search({ location: 'berlin', query: 'backend' }))).rows), ['arbeitnow-1']);
  assert.deepEqual(ids((await persistence.listJobs(search({ query: 'data engineer' }))).rows), ['employer-2', 'employer-3']);
  store.close();
});
