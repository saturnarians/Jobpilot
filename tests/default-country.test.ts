import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { createScoringService, readDefaultCountry } from '../packages/composition/src/scoring-runtime.ts';

// JobPilot launches in Nigeria: a resume without a country counts as Nigeria (JOBPILOT_DEFAULT_COUNTRY, default NG),
// so such users never get matches only open in other countries. A resume's own country always wins.
const LOCATIONS = ['Remote - Nigeria', 'Remote, Africa', 'Remote (EMEA)', 'Remote - Worldwide', 'Remote', 'Remote - US', 'Remote - UK', 'Remote - Kenya'];

async function setup(location?: { countryCode?: string; city?: string }) {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-country-')), 'db.sqlite'));
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const resumes = new ResumeService(store);
  await resumes.put(userId, tenantId, { basics: { name: 'Ada', label: 'Backend Engineer', ...(location ? { location } : {}) },
    skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL'] }] });
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://example.com/feed','Public API','https://example.com/terms',$1,'S','["example.com"]',1,$1,$1)`, [now]);
  for (const [index, place] of LOCATIONS.entries()) {
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'s',$1,'Backend Engineer',$2,$3,'REMOTE','TypeScript, Node.js and PostgreSQL.','https://example.com/' || $1,'https://example.com/' || $1,$4,$4,$4,$1,$1,0)`,
      [`job-${index}`, `Company ${index}`, place, now]);
  }
  return { store, resumes, userId, tenantId };
}

async function matchedPlaces(defaultCountry: string | null, location?: { countryCode?: string; city?: string }) {
  const { store, resumes, userId, tenantId } = await setup(location);
  try {
    const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: null, aiPerUserPerDay: 0, defaultCountry });
    await scoring.createSearch(userId, tenantId, { name: 'Backend', query: 'backend', minScore: 1 });
    await scoring.runPass(userId, tenantId);
    const rows = await store.query<{ location: string }>(`SELECT j.location FROM application_queue q JOIN jobs j ON j.id = q.job_id WHERE q.user_id = $1`, [userId]);
    const home = await scoring.home(userId, tenantId);
    return { places: rows.map((row) => row.location).sort(), home };
  } finally { store.close(); }
}

test('no country on the resume: counts as Nigeria, so Nigeria, Africa, EMEA, worldwide and plain remote jobs match, other countries do not', async () => {
  const { places, home } = await matchedPlaces('NG');
  assert.deepEqual(home, [{ country: 'NG' }]);
  assert.deepEqual(places, ['Remote', 'Remote (EMEA)', 'Remote - Nigeria', 'Remote - Worldwide', 'Remote, Africa'].sort());
});

test('a resume\'s own country always wins over the default', async () => {
  const { places, home } = await matchedPlaces('NG', { countryCode: 'KE' });
  assert.deepEqual(home, [{ country: 'KE' }]);
  assert.ok(places.includes('Remote - Kenya') && !places.includes('Remote - Nigeria'), places.join(', '));
});

test('with the default turned off (none), a resume without a country has no limit, as before', async () => {
  const { places, home } = await matchedPlaces(null);
  assert.deepEqual(home, []);
  assert.equal(places.length, LOCATIONS.length);
});

test('JOBPILOT_DEFAULT_COUNTRY: NG when unset, none for no limit, any known two-letter code, anything else stops start-up', () => {
  assert.equal(readDefaultCountry({}), 'NG');
  assert.equal(readDefaultCountry({ JOBPILOT_DEFAULT_COUNTRY: '' }), 'NG');
  assert.equal(readDefaultCountry({ JOBPILOT_DEFAULT_COUNTRY: 'none' }), null);
  assert.equal(readDefaultCountry({ JOBPILOT_DEFAULT_COUNTRY: 'gh' }), 'GH');
  assert.throws(() => readDefaultCountry({ JOBPILOT_DEFAULT_COUNTRY: 'Nigeria' }), /two-letter country code/);
  assert.throws(() => readDefaultCountry({ JOBPILOT_DEFAULT_COUNTRY: 'XX' }), /two-letter country code/);
});

test('the server-side service reads the setting', async () => {
  const { store, resumes, userId, tenantId } = await setup();
  try {
    assert.deepEqual(await createScoringService(store, resumes, null, {}).home(userId, tenantId), [{ country: 'NG' }]);
    assert.deepEqual(await createScoringService(store, resumes, null, { JOBPILOT_DEFAULT_COUNTRY: 'none' }).home(userId, tenantId), []);
  } finally { store.close(); }
});
