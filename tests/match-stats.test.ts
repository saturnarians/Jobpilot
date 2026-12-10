import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { MatchStatsService, summarize } from '../packages/observability/src/matches.ts';

test('summary: median not average is the headline, zeros are counted, ranges add up', () => {
  const report = summarize([0, 0, 2, 3, 5, 8, 400]);
  assert.equal(report.median, 3);
  assert.equal(report.average, 59.7, 'one heavy user drags the average far above the typical user');
  assert.equal(report.zero, 2);
  assert.equal(report.zeroShare, 0.286);
  assert.equal(report.p90, 400);
  assert.deepEqual(report.distribution.map((bucket) => bucket.users), [2, 2, 2, 0, 1]);
  assert.equal(summarize([1, 4]).median, 2.5);
  assert.deepEqual({ median: summarize([]).median, zeroShare: summarize([]).zeroShare }, { median: null, zeroShare: null });
});

test('report: counts queued jobs in the window for searching users only', async () => {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-matches-')), 'db.sqlite'));
  const auth = new AuthService(store);
  const now = new Date('2026-12-10T12:00:00Z');
  const ids: Record<string, { userId: string; tenantId: string }> = {};
  for (const name of ['busy', 'quiet', 'idle', 'admin', 'banned']) {
    const { userId } = await auth.register(`${name}@example.com`, 'correct horse battery staple');
    const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
    ids[name] = { userId, tenantId };
  }
  await store.execute("UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'");
  await store.execute("UPDATE users SET suspended_at = $1 WHERE email = 'banned@example.com'", [now.toISOString()]);
  const at = now.toISOString();
  const search = async (name: string) => {
    const id = randomUUID();
    await store.execute(`INSERT INTO saved_searches (id, user_id, tenant_id, name, query, created_at, updated_at) VALUES ($1, $2, $3, 'Jobs', 'engineer', $4, $4)`,
      [id, ids[name].userId, ids[name].tenantId, at]);
    return id;
  };
  const searches = { busy: await search('busy'), quiet: await search('quiet'), admin: await search('admin'), banned: await search('banned') };
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','s','https://example.com/feed','Test','s','["example.com"]',1,$1,$1)`, [at]);
  let n = 0;
  const queue = async (name: string, options: { daysAgo?: number; status?: string; fromSearch?: boolean } = {}) => {
    const jobId = `job-${n++}`;
    const created = new Date(now.getTime() - (options.daysAgo ?? 1) * 86_400_000).toISOString();
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key)
      VALUES ($1,'s',$1,'Engineer','Acme','x','https://example.com/a','https://example.com/s',$2,$2,$2,$1,$1)`, [jobId, created]);
    await store.execute(`INSERT INTO application_queue (id, user_id, tenant_id, job_id, saved_search_id, status, score, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,8,$7,$7)`,
      [randomUUID(), ids[name].userId, ids[name].tenantId, jobId, options.fromSearch === false ? null : searches[name as keyof typeof searches], options.status ?? 'QUEUED', created]);
  };
  for (let i = 0; i < 3; i++) await queue('busy');
  await queue('busy', { status: 'DISMISSED' }); // queued by a search, then dismissed: still a match
  await queue('busy', { daysAgo: 10 }); // outside the 7-day window
  await queue('quiet', { status: 'DISMISSED', fromSearch: false }); // dismissed from the job list, never queued: not a match
  await queue('admin'); await queue('banned');

  const report = await new MatchStatsService(store, () => now).report(7);
  assert.equal(report.users, 3, 'admins and suspended accounts are left out');
  assert.deepEqual({ searching: report.searching, notSearching: report.notSearching }, { searching: 2, notSearching: 1 });
  assert.deepEqual({ total: report.total, median: report.median, zero: report.zero }, { total: 4, median: 2, zero: 1 });
  assert.equal((await new MatchStatsService(store, () => now).report(30)).total, 5);
  await assert.rejects(new MatchStatsService(store).report(0), RangeError);
  assert.ok(!JSON.stringify(report).includes('@example.com') && !JSON.stringify(report).includes(ids.busy.userId), 'totals only');
  store.close();
});
