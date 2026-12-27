import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homePlaces, matchPlace, readPlaces, wantedPlaces } from '../packages/matching/src/places.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';

const read = (text: string) => { const { worldwide, places } = readPlaces(text); return worldwide ? 'WORLDWIDE' : places.map(({ country, state }) => country + (state ? `-${state}` : '')).sort().join(' '); };

test('locations are read to a country and state', () => {
  for (const [text, expected] of Object.entries({
    'Austin, TX': 'US-TX', 'Atlanta, Georgia': 'US-GA', 'Tbilisi, Georgia': 'GE-51', Georgia: 'GE', 'London, Ontario': 'CA-08', London: 'GB-ENG', 'Paris, Texas': 'US-TX',
    'Lagos, Lagos': 'NG-05', 'Lagos, Nigeria': 'NG-05', 'Lagos, Portugal': 'PT-09', 'Toulouse, Occitanie, France': 'FR-76', 'München, Bayern, Deutschland': 'DE-02', Köln: 'DE-07',
    'Remote - US': 'US', 'US-Remote': 'US', 'Remote in the UK or Ireland': 'GB IE', 'Nigeria, Kenya': 'KE NG', 'New York, NY (HQ)': 'US-NY', 'Epe, Gelderland, Nederland': 'NL-03',
    'Boston, Massachusetts, United States; Atlanta, Georgia, United States': 'US-GA US-MA', 'Novi Sad, Serbia, EMEA': 'RS-VO', 'Anywhere in France': 'FR', Romania: 'RO', Florida: 'US-FL',
    'Remote (Global)': 'WORLDWIDE', Anywhere: 'WORLDWIDE', Remote: '', Hybrid: '', '': '',
  })) assert.equal(read(text), expected, text);
});

test('a job matches by country and state; what the posting leaves out is unclear, never a yes', () => {
  const nigeria = [{ country: 'NG' }], lagos = readPlaces('Lagos').places;
  const match = (location: string | null, workMode: string, wanted = nigeria) => matchPlace({ location, workMode }, wanted);
  assert.equal(match('Lagos, Nigeria', 'ONSITE'), 'YES');
  assert.equal(match('Remote, EMEA', 'REMOTE'), 'YES');
  assert.equal(match('Worldwide', 'REMOTE'), 'YES');
  assert.equal(match('Remote - US', 'REMOTE'), 'NO');
  assert.equal(match('Remote', 'REMOTE'), 'UNCLEAR');
  assert.equal(match(null, 'UNKNOWN'), 'UNCLEAR');
  assert.equal(match('EMEA', 'ONSITE'), 'UNCLEAR', 'an office somewhere in the region');
  assert.equal(match('Romania', 'REMOTE', [{ country: 'OM' }]), 'NO', '"oman" is inside "Romania"');
  assert.equal(match('Kano, Nigeria', 'ONSITE', lagos), 'NO');
  assert.equal(match('Kano, Nigeria', 'REMOTE', lagos), 'YES');
  assert.equal(match('Nigeria', 'ONSITE', lagos), 'UNCLEAR');
});

test('a search looks at its own location, else the country on the resume; "Anywhere" is no limit', () => {
  const home = homePlaces({ city: 'Ikeja', countryCode: 'NG' });
  assert.deepEqual(home, [{ country: 'NG' }]);
  assert.deepEqual(homePlaces({ city: 'Austin', region: 'TX' }), [{ country: 'US' }]);
  assert.deepEqual(homePlaces(undefined), []);
  assert.deepEqual(wantedPlaces('', home), home);
  assert.equal(wantedPlaces('', []), null);
  assert.equal(wantedPlaces('Anywhere', home), null);
});

test('job search filters by place, and falls back to the text for words that are no place', async () => {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-places-')), 'db.sqlite'));
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('acme','Acme','https://example.com/feed','Public API','https://example.com/terms',$1,'Acme','["example.com"]',1,$1,$1)`, [now]);
  for (const location of ['Lagos', 'Remote - US', 'Remote', 'Bucharest, Romania', 'Zyxville']) {
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'acme',$1,'Engineer','Acme',$1,$2,'https://example.com/a','https://example.com/s',$3,$3,$3,$1,$1,0)`, [location, location.startsWith('Remote') ? 'REMOTE' : 'ONSITE', now]);
  }
  const persistence = new ApiPersistence(store);
  const find = async (extra: object) => { const { rows, total } = await persistence.listJobs({ query: '', location: '', workMode: '', limit: 50, offset: 0, ...extra });
    assert.equal(total, rows.length); return rows.map((row) => row.id).sort(); };
  assert.deepEqual(await find({ location: 'Nigeria' }), ['Lagos']);
  assert.deepEqual(await find({ home: [{ country: 'NG' }], unclearPlaces: true }), ['Lagos', 'Remote', 'Zyxville']);
  assert.deepEqual(await find({ home: [{ country: 'NG' }], unclearPlaces: true, workMode: 'LOCAL' }), ['Lagos', 'Zyxville'], 'local leaves out remote jobs');
  assert.deepEqual(await find({ workMode: 'LOCAL' }), ['Bucharest, Romania', 'Lagos', 'Zyxville']);
  assert.deepEqual(await find({ query: 'baker', location: 'Nigeria', similarIds: ['Lagos', 'Remote - US', 'Bucharest, Romania'] }), ['Lagos'], 'similar jobs keep to the place too');
  assert.deepEqual(await find({ location: 'Oman' }), []);
  assert.deepEqual(await find({ location: 'zyxv' }), ['Zyxville']);
  assert.equal((await find({ location: 'Anywhere', home: [{ country: 'NG' }] })).length, 5);
  store.close();
});

test('matched jobs follow the search location, also for jobs scored earlier', async () => {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-places-')), 'db.sqlite'));
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const resumes = new ResumeService(store);
  await resumes.put(userId, tenantId, { basics: { label: 'Engineer', location: { countryCode: 'NG' } }, skills: [{ name: 'TypeScript' }] });
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('acme','Acme','https://example.com/feed','Public API','https://example.com/terms',$1,'Acme','["example.com"]',1,$1,$1)`, [now]);
  for (const location of ['Lagos', 'Remote - US', 'Remote']) {
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'acme',$1,'Engineer','Acme',$1,'REMOTE','TypeScript','https://example.com/a','https://example.com/s',$2,$2,$2,$1,$1,0)`, [location, now]);
  }
  const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: null, aiPerUserPerDay: 0 });
  const search = await scoring.createSearch(userId, tenantId, { name: 'Everywhere', query: 'engineer', location: 'Anywhere', minScore: 1 });
  await scoring.runPass(userId, tenantId);
  const shown = async (limit = 20, offset = 0) => { const { rows, total } = await scoring.recommendations(userId, tenantId, { minScore: 1, limit, offset });
    return [total, rows.map((job) => `${job.id}${job.placeUnclear ? '?' : ''}`).sort()]; };
  assert.deepEqual(await shown(), [3, ['Lagos', 'Remote', 'Remote - US']]);
  await scoring.updateSearch(userId, tenantId, search.id, { location: '' });
  assert.deepEqual(await shown(), [2, ['Lagos', 'Remote?']], 'the country on the resume');
  assert.equal(((await shown(1, 1))[1] as string[]).length, 1);
  assert.equal((await scoring.updateSearch(userId, tenantId, search.id, { workMode: 'LOCAL' })).workMode, 'LOCAL');
  assert.deepEqual(await shown(), [0, []], 'every job here is remote');
  await scoring.updateSearch(userId, tenantId, search.id, { location: 'Anywhere' });
  assert.deepEqual(await shown(), [0, []], 'also without a place');
  assert.equal((await scoring.listSearches(userId, tenantId))[0]!.workMode, 'LOCAL', 'kept');
  await scoring.updateSearch(userId, tenantId, search.id, { workMode: 'REMOTE' });
  assert.equal((await shown())[0], 3);
  store.close();
});
