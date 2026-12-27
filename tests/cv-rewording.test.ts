import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sameClaim } from '../packages/generation/src/reword-points.ts';
import { DailyCallBudget, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import { cvRewording } from '../packages/composition/src/cv-rewording.ts';
import { tailoredMaterials } from '../packages/composition/src/tailored-materials.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';

test('a rewording may change grammar and order, never the claim', () => {
  const ok = [['Was responsible for building APIs with Node.js', 'Built APIs in Node.js'], ['With Redis caching, cut p95 latency by 40%', 'Reduced p95 latency by 40% using Redis caching'],
    ['Helped the team build a dashboard', 'Assisted the team in building a dashboard']];
  const bad = [
    ['Built APIs with Node.js', 'Built scalable APIs with Node.js', 'an added adjective'], ['Built APIs', 'Built APIs with Kubernetes', 'an added skill'],
    ['Cut latency by 40%', 'Cut latency by 60%', 'a changed number'], ['Cut latency by 40%', 'Cut latency', 'a lost number'],
    ['Cut cost by 10% and latency by 40%', 'Cut latency by 10% and cost by 40%', 'swapped results'], ['Moved data from AWS to GCP', 'Moved data from GCP to AWS', 'a reversed direction'],
    ['Helped build the billing service', 'Built the billing service', 'a lost "helped"'], ['We built the billing service', 'Built the billing service', 'team work claimed alone'],
    ['Worked on payments', 'Led payments', 'a bigger role'], ['Tested the API', 'Built the API', 'different work'], ['Did not use Redis in production', 'Used Redis in production', 'a lost "not"'],
    ['Migrated MySQL to Postgres', 'Migrated Postgres to MySQL', 'a reversed migration'], ['Replaced Java with Go', 'Replaced Go with Java', 'a reversed replacement'],
    ['Trained by senior engineers', 'Trained senior engineers', 'a lost "by"'], ['Ran tests before deploys', 'Ran deploys before tests', 'a reversed order'],
    ['Built the API', 'Successfully built the API', 'an added "successfully"'],
    ['Built APIs', '', 'nothing'], ['Cut cost by 10', 'Cut cost by 10%', 'an added unit'],
  ] as const;
  for (const [own, proposed] of ok) assert.equal(sameClaim(own!, proposed!), true, proposed);
  for (const [own, proposed, why] of bad) assert.equal(sameClaim(own, proposed), false, why);
});

test('the attached CV uses the checked AI wording, the same every time, and the user\'s own words without it', async () => {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-reword-')), 'db.sqlite'));
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const persistence = new ApiPersistence(store);
  const requests: GenerationRequest[] = [];
  let answer: () => string = () => JSON.stringify({ points: [{ index: 0, text: 'Built payment APIs in Node.js' }, { index: 1, text: 'Led the Redis migration' }, { index: 9, text: 'Invented' }] });
  let enabled = true;
  const candidateProfiles = { getGenerationPreference: async () => ({ enabled, maxMaterialsPerJob: 3, updatedAt: null }) };
  const config = { budget: new DailyCallBudget(10), timeoutMs: 1000, generator: { model: 'fake', generate: async (request: GenerationRequest) => { requests.push(request); return { text: answer(), model: 'fake', inputTokens: 1, outputTokens: 1 }; } } };
  const resume = { basics: { name: 'Ada' }, work: [{ name: 'Acme', highlights: ['Was responsible for building payment APIs with Node.js', 'Helped with the Redis migration'] }] };
  const make = (title: string, ai = true) => tailoredMaterials({ resumes: { get: async () => ({ resume }) }, cvReader: { read: async () => { throw new Error('unused'); } },
    reword: cvRewording({ persistence, candidateProfiles, config: ai ? config : null }) }, { userId, tenantId, facts: [], job: { title, description: 'Node.js payment APIs and Redis' } });

  assert.match((await make('Backend', false))!.cv.text, /• Was responsible for building/, 'a page view before any fill asks no model');
  assert.equal(requests.length, 0);
  const first = (await make('Backend'))!;
  assert.match(first.cv.text, /• Built payment APIs in Node\.js\n• Helped with the Redis migration/, 'the invented "Led" is dropped');
  assert.match(first.coverLetter, /I built payment APIs in Node\.js/);
  answer = () => JSON.stringify({ points: [{ index: 0, text: 'Building payment APIs with Node.js' }] });
  assert.equal((await make('Backend'))!.cv.text, first.cv.text);
  assert.equal((await make('Backend', false))!.cv.text, first.cv.text, 'the download shows what was sent');
  assert.equal(requests.length, 1);

  // A failed call keeps the user's words, also for the submit run that follows the review.
  answer = () => { throw new Error('down'); };
  const plain = (await make('Platform'))!.cv.text;
  assert.match(plain, /• Was responsible for building/);
  answer = () => JSON.stringify({ points: [{ index: 0, text: 'Built payment APIs in Node.js' }] });
  assert.equal((await make('Platform'))!.cv.text, plain);

  enabled = false;
  assert.match((await make('Backend'))!.cv.text, /• Was responsible for building/, 'AI generation off: never reworded');
  assert.equal(requests.length, 2);
  store.close();
});
