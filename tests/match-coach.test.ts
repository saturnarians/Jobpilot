import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { MatchCoach } from '../packages/scoring/src/match-coach.ts';

const CV = { basics: { label: 'Backend Engineer' }, skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL'] }] };

async function setup() {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-coach-')), 'db.sqlite'));
  const auth = new AuthService(store);
  const resumes = new ResumeService(store);
  const persistence = new ApiPersistence(store);
  let clock = new Date('2026-12-10T12:00:00Z');
  const now = () => clock;
  const scoring = new ScoringService(store, { persistence, resumes, generation: null, aiPerUserPerDay: 0, now } as never);
  const coach = new MatchCoach(store, scoring, persistence, now);
  const user = async (email: string, cv: unknown = CV) => {
    const { userId } = await auth.register(email, 'correct horse battery staple');
    const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
    if (cv) await resumes.put(userId, tenantId, cv);
    return { userId, tenantId };
  };
  const at = clock.toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','s','https://example.com/feed','Test','s','["example.com"]',1,$1,$1)`, [at]);
  const job = (id: string, title: string, location: string, mode: string, description: string) => store.execute(
    `INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
     VALUES ($1,'s',$1,$2,'Acme',$3,$4,$5,'https://example.com/a','https://example.com/s',$6,$6,$6,$1,$1,0)`, [id, title, location, mode, description, at]);
  // Partial fits (title matches, one skill): rules score about 6/10.
  for (let i = 0; i < 6; i++) await job(`berlin-${i}`, 'Backend Engineer', 'Berlin, Germany', 'ONSITE', 'We use TypeScript.');
  await job('lagos-0', 'Backend Engineer', 'Lagos, Nigeria', 'HYBRID', 'We use TypeScript.');
  return { store, scoring, coach, user, tick: (days: number) => { clock = new Date(clock.getTime() + days * 86_400_000); } };
}

test('below the bar: suggests the smallest step down that would match, never below 5; Apply changes the search', async () => {
  const { store, scoring, coach, user } = await setup();
  const ada = await user('ada@example.com');
  const search = await scoring.createSearch(ada.userId, ada.tenantId, { name: 'Backend', query: 'backend', minScore: 9 });
  await scoring.runPass(ada.userId, ada.tenantId);
  const best = (await store.queryOne<{ best: number }>('SELECT MAX(score) AS best FROM job_scores'))!.best;
  assert.ok(best >= 5 && best < 9, `fixture scores ${best}`);

  assert.deepEqual(await coach.sweep(), { checked: 1, offered: 1, expired: 0 });
  const suggestion = (await coach.pending(ada.userId, ada.tenantId))!;
  assert.equal(suggestion.kind, 'LOWER_MINIMUM');
  assert.deepEqual(suggestion.change, { minScore: best });
  assert.equal(suggestion.expected, 7);
  assert.match(suggestion.message, new RegExp(`to ${best}/10: that would have matched 7 jobs`));
  assert.equal((await scoring.listSearches(ada.userId, ada.tenantId))[0].minScore, 9, 'nothing changed yet');

  // Another user can't act on it.
  const eve = await user('eve@example.com');
  await assert.rejects(coach.accept(eve.userId, eve.tenantId, suggestion.id), /no longer open/);

  const updated = await coach.accept(ada.userId, ada.tenantId, suggestion.id);
  assert.equal(updated.minScore, best);
  assert.equal((await scoring.listSearches(ada.userId, ada.tenantId)).find((item) => item.id === search.id)!.lastRunAt, null, 're-scored on the next pass');
  await scoring.runPass(ada.userId, ada.tenantId);
  assert.equal(await scoring.whyNoMatches(ada.userId, ada.tenantId), null, 'and now it matches');
  assert.deepEqual(await coach.stats(), { offered: 1, accepted: 1, dismissed: 0, expired: 0, pending: 0 });
  store.close();
});

test('few results: suggests dropping the filter that gains most; one suggestion a week; expires after 14 days', async () => {
  const { store, scoring, coach, user, tick } = await setup();
  const ada = await user('ada@example.com');
  // On-site in Lagos finds nothing; without the city it finds the 6 Berlin jobs, without on-site only the 1 Lagos job.
  await scoring.createSearch(ada.userId, ada.tenantId, { name: 'Lagos backend', query: 'backend', location: 'Lagos', workMode: 'ONSITE', minScore: 5 });
  await scoring.runPass(ada.userId, ada.tenantId);
  const first = (await coach.offer(ada.userId, ada.tenantId))!;
  assert.equal(first.kind, 'DROP_LOCATION');
  assert.deepEqual(first.change, { location: '' });
  assert.equal(first.expected, 6);

  await coach.dismiss(ada.userId, ada.tenantId, first.id);
  assert.equal(await coach.pending(ada.userId, ada.tenantId), null);
  assert.equal((await coach.sweep()).offered, 0, 'no new suggestion within a week of the last');
  assert.equal((await scoring.listSearches(ada.userId, ada.tenantId))[0].location, 'Lagos', 'No thanks changes nothing');

  tick(8);
  await scoring.runPass(ada.userId, ada.tenantId);
  assert.equal((await coach.sweep()).offered, 1, 'a week later it may ask again');
  tick(15);
  assert.equal((await coach.sweep()).expired, 1, 'an unanswered suggestion expires');
  store.close();
});

test('no suggestion when there is nothing honest to suggest', async () => {
  const { store, scoring, coach, user } = await setup();
  const empty = await user('empty@example.com', null);
  await scoring.createSearch(empty.userId, empty.tenantId, { name: 'Backend', query: 'backend', minScore: 9 });
  await scoring.runPass(empty.userId, empty.tenantId);
  assert.equal(await coach.offer(empty.userId, empty.tenantId), null, 'empty CV: the fix is the CV');

  const picky = await user('picky@example.com', { basics: { label: 'Platform Engineer' } });
  await scoring.createSearch(picky.userId, picky.tenantId, { name: 'Backend', query: 'backend', minScore: 6 });
  await scoring.runPass(picky.userId, picky.tenantId);
  const best = (await store.queryOne<{ best: number }>('SELECT MAX(score) AS best FROM job_scores WHERE user_id = $1', [picky.userId]))!.best;
  assert.ok(best < 5, `fixture: title-only scores ${best}`);
  assert.equal(await coach.offer(picky.userId, picky.tenantId), null, 'never suggests going below 5/10');
  store.close();
});
