import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { PIPELINE_CONSENT_VERSION, ScoringError, ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { PipelineService, readCap, type PipelineDeps } from '../packages/scoring/src/pipeline-service.ts';
import { createPipelineService } from '../packages/composition/src/scoring-runtime.ts';
import { PrefillError } from '../packages/browser-prefill/src/prefill-service.ts';

const CONSENT = { version: PIPELINE_CONSENT_VERSION, prepare: true, fill: true };

async function setup(caps = { preparePerDay: 20, fillPerDay: 10, submitPerDay: 10 }, jobs = 4) {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-pipeline-')), 'db.sqlite'));
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const resumes = new ResumeService(store);
  await resumes.put(userId, tenantId, { basics: { label: 'Backend Engineer', location: { countryCode: 'NG' } }, skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL'] }] });
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('greenhouse-acme','Acme','https://example.com/feed','Public API','https://example.com/terms',$1,'Acme','["example.com"]',1,$1,$1)`, [now]);
  for (let index = 0; index < jobs; index++) {
    // Descriptions with fewer matching skills score lower, so the order is deterministic: job-0 best.
    const description = ['TypeScript, Node.js and PostgreSQL.', 'TypeScript and Node.js.', 'TypeScript.', 'Backend work.'][index % 4];
    await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'greenhouse-acme',$1,'Backend Engineer','Acme','Remote, Nigeria','REMOTE',$2,'https://boards.greenhouse.io/acme/jobs/' || $1,'https://example.com/s/' || $1,$3,$3,$3,$1,$1,0)`,
      [`job-${index}`, description, now]);
  }
  const profileId = randomUUID();
  await store.execute(`INSERT INTO candidate_profiles (id, user_id, tenant_id, name, version, created_at, updated_at) VALUES ($1, $2, $3, 'Main', 1, $4, $4)`, [profileId, userId, tenantId, now]);
  const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: null, aiPerUserPerDay: 0 });
  const search = await scoring.createSearch(userId, tenantId, { name: 'Backend', query: 'backend', minScore: 1 });
  await scoring.runPass(userId, tenantId);

  const calls = { prepare: [] as string[], fill: [] as string[], submit: [] as boolean[] };
  let fillOutcome: Awaited<ReturnType<PipelineDeps['fill']>> | null = null;
  const pipeline = new PipelineService(store, {
    scoring, caps,
    prepare: async (_user, _tenant, url, key) => {
      calls.prepare.push(key);
      const sessionId = randomUUID();
      await store.execute(`INSERT INTO instant_apply_sessions (id, user_id, tenant_id, source_url, source_host, consent_policy_version, process_consent_at, status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, 'example.com', '1', $5, 'PENDING', $5, $5)`, [sessionId, userId, tenantId, url, new Date().toISOString()]);
      return { sessionId };
    },
    fill: async ({ idempotencyKey, submit }) => { calls.fill.push(idempotencyKey); calls.submit.push(submit); return fillOutcome ?? { prefillId: 'prefill-1', submitted: submit }; },
  });
  const extractAll = () => store.execute(`UPDATE instant_apply_sessions SET status = 'EXTRACTED'`);
  return { store, scoring, pipeline, search, calls, userId, tenantId, profileId, extractAll, setFill: (outcome: NonNullable<typeof fillOutcome>) => { fillOutcome = outcome; } };
}

test('nothing happens until the user turns the pipeline on for a search', async () => {
  const { store, pipeline, calls, userId, tenantId } = await setup();
  assert.deepEqual(await pipeline.usersWithWork(), []);
  const result = await pipeline.advance(userId, tenantId);
  assert.deepEqual([result.prepared, result.fillsRequested], [0, 0]);
  assert.equal(calls.prepare.length, 0);
  store.close();
});

test('turning automation on needs the exact consent and a profile the user owns', async () => {
  const { store, scoring, search, userId, tenantId, profileId } = await setup();
  const owns = async (id: string) => id === profileId;
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true }, owns), /consent/i);
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, consent: { version: 'old', prepare: true } }, owns), /consent/i);
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoFill: true, consent: CONSENT }, owns), /preparation on too/);
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, consent: CONSENT }, owns), /candidate profile/);
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, candidateProfileId: 'someone-elses', consent: CONSENT }, owns),
    (error: ScoringError) => error.code === 'VALIDATION');
  const on = await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, candidateProfileId: profileId, consent: CONSENT }, owns);
  assert.deepEqual([on.autoPrepare, on.autoFill, on.candidateProfileId], [true, true, profileId]);
  const stored = await store.queryOne<{ version: string; prepareAt: string | null; fillAt: string | null }>(
    `SELECT auto_consent_version AS version, auto_prepare_consented_at AS "prepareAt", auto_fill_consented_at AS "fillAt" FROM saved_searches WHERE id = $1`, [search.id]);
  assert.equal(stored?.version, PIPELINE_CONSENT_VERSION);
  assert.ok(stored?.prepareAt && stored.fillAt);

  // Turning prepare off turns fill off too and clears both consents.
  const off = await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: false }, owns);
  assert.deepEqual([off.autoPrepare, off.autoFill], [false, false]);
  const cleared = await store.queryOne<{ version: string | null; prepareAt: string | null }>(
    `SELECT auto_consent_version AS version, auto_prepare_consented_at AS "prepareAt" FROM saved_searches WHERE id = $1`, [search.id]);
  assert.deepEqual([cleared?.version, cleared?.prepareAt], [null, null]);
  await assert.rejects(scoring.setAutomation('someone-else', tenantId, search.id, { autoPrepare: false }, owns), /not found/);
  store.close();
});

test('prepares best first within the daily cap, then fills what was read, never twice', async () => {
  const { store, scoring, pipeline, search, calls, userId, tenantId, profileId, extractAll } = await setup({ preparePerDay: 3, fillPerDay: 2, submitPerDay: 10 });
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, candidateProfileId: profileId, consent: CONSENT }, async () => true);
  assert.deepEqual(await pipeline.usersWithWork(), [{ userId, tenantId }]);

  const first = await pipeline.advance(userId, tenantId);
  assert.equal(first.prepared, 3);
  assert.equal(first.stoppedBecause, 'PREPARE_CAP');
  assert.deepEqual(calls.prepare, ['queue:job-0:auto', 'queue:job-1:auto', 'queue:job-2:auto'], 'highest score first');
  assert.equal(first.fillsRequested, 0, 'nothing to fill until the pages are read');

  await extractAll();
  const second = await pipeline.advance(userId, tenantId);
  assert.equal(second.prepared, 0, 'the daily prepare cap still holds');
  assert.equal(second.fillsRequested, 2);
  assert.equal(second.stoppedBecause, 'PREPARE_CAP');
  assert.deepEqual(calls.fill, ['queue:job-0:fill', 'queue:job-1:fill']);
  assert.deepEqual(calls.submit, [false, false], 'without auto-submit, fills never ask to submit');

  const third = await pipeline.advance(userId, tenantId);
  assert.equal(third.fillsRequested, 0, 'the fill cap holds, and filled jobs are not filled again');
  const queue = await scoring.queue(userId, tenantId) as Array<{ jobId: string; preparedBy: string; fillState: string | null }>;
  assert.deepEqual(queue.filter((item) => item.fillState === 'REQUESTED').map((item) => item.jobId).sort(), ['job-0', 'job-1']);
  assert.ok(queue.filter((item) => item.jobId !== 'job-3').every((item) => item.preparedBy === 'PIPELINE'));
  store.close();
});

test('unsupported portals and the plan limit are handled without retry storms', async () => {
  const { store, scoring, pipeline, search, calls, userId, tenantId, profileId, extractAll, setFill } = await setup({ preparePerDay: 10, fillPerDay: 10, submitPerDay: 10 }, 2);
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, candidateProfileId: profileId, consent: CONSENT }, async () => true);
  await pipeline.advance(userId, tenantId);
  await extractAll();

  setFill({ reason: 'PLAN_LIMIT' });
  const limited = await pipeline.advance(userId, tenantId);
  assert.equal(limited.stoppedBecause, 'PLAN_LIMIT');
  assert.equal(calls.fill.length, 1, 'stops at the first plan-limit answer');

  setFill({ reason: 'UNSUPPORTED' });
  const unsupported = await pipeline.advance(userId, tenantId);
  assert.equal(unsupported.skipped, 2);
  const before = calls.fill.length;
  await pipeline.advance(userId, tenantId);
  assert.equal(calls.fill.length, before, 'an unsupported portal is not retried');
  assert.deepEqual(await pipeline.usersWithWork(), [], 'nothing left for the worker to do');
  store.close();
});

test('a refused URL fails that item only; a paused search stops the pipeline', async () => {
  const { store, scoring, search, userId, tenantId } = await setup({ preparePerDay: 10, fillPerDay: 10, submitPerDay: 10 }, 3);
  let attempts = 0;
  const pipeline = new PipelineService(store, { scoring, caps: { preparePerDay: 10, fillPerDay: 10, submitPerDay: 10 },
    prepare: async () => { attempts++; throw new Error('blocked host'); }, fill: async () => ({ reason: 'UNSUPPORTED' }) });
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, consent: CONSENT }, async () => true);
  const result = await pipeline.advance(userId, tenantId);
  assert.deepEqual([result.prepared, result.skipped, attempts], [0, 3, 3]);
  assert.equal((await scoring.counts(userId, tenantId)).FAILED, 3);
  await scoring.updateSearch(userId, tenantId, search.id, { active: false });
  assert.deepEqual(await pipeline.usersWithWork(), []);
  store.close();
});

test('caps are read safely from the environment', () => {
  assert.equal(readCap({}, 'X', 20, 500), 20);
  assert.equal(readCap({ X: '0' }, 'X', 20, 500), 0);
  assert.throws(() => readCap({ X: '501' }, 'X', 20, 500), /0 to 500/);
  assert.throws(() => readCap({ X: 'many' }, 'X', 20, 500));
});

test('auto-submit needs auto-fill and its own consent, then asks to submit within the daily submit cap', async () => {
  const { store, scoring, pipeline, search, calls, userId, tenantId, profileId, extractAll } = await setup({ preparePerDay: 10, fillPerDay: 10, submitPerDay: 2 }, 3);
  const owns = async () => true;
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoSubmit: true, consent: { ...CONSENT, submit: true } }, owns), /filling on too/);
  await assert.rejects(scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, autoSubmit: true, candidateProfileId: profileId, consent: CONSENT }, owns), /submit/);
  const on = await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, autoSubmit: true, candidateProfileId: profileId, consent: { ...CONSENT, submit: true } }, owns);
  assert.equal(on.autoSubmit, true);
  assert.ok((await store.queryOne<{ at: string | null }>('SELECT auto_submit_consented_at AS at FROM saved_searches WHERE id = $1', [search.id]))?.at);

  await pipeline.advance(userId, tenantId);
  await extractAll();
  const result = await pipeline.advance(userId, tenantId);
  assert.deepEqual([result.fillsRequested, result.submitsRequested], [3, 2]);
  assert.deepEqual(calls.submit, [true, true, false], 'past the submit cap, the form is still filled for the user');

  // Turning filling off turns submitting off and clears its consent.
  const off = await scoring.setAutomation(userId, tenantId, search.id, { autoFill: false }, owns);
  assert.equal(off.autoSubmit, false);
  assert.equal((await store.queryOne<{ at: string | null }>('SELECT auto_submit_consented_at AS at FROM saved_searches WHERE id = $1', [search.id]))?.at, null);
  store.close();
});

test('auto-submit only sends jobs clearly open where the user looks; the others are filled and wait', async () => {
  const { store, scoring, pipeline, search, calls, userId, tenantId, profileId, extractAll } = await setup(undefined, 3);
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, autoSubmit: true, candidateProfileId: profileId, consent: { ...CONSENT, submit: true } }, async () => true);
  await store.execute(`UPDATE jobs SET location = 'Remote' WHERE id = 'job-0'`);
  await store.execute(`UPDATE jobs SET location = 'Remote - US' WHERE id = 'job-1'`);
  await pipeline.advance(userId, tenantId);
  await extractAll();
  const result = await pipeline.advance(userId, tenantId);
  assert.deepEqual([result.fillsRequested, result.submitsRequested], [3, 1]);
  assert.deepEqual(calls.submit, [false, false, true]);
  assert.deepEqual((await scoring.queue(userId, tenantId)).map((item) => item.placeUnclear), [true, true, false]);

  // Switched to local jobs after it was found: a remote job is no longer sent without asking.
  assert.deepEqual(await scoring.placeMatches(userId, tenantId, ['REMOTE', 'HYBRID'].map((workMode) => ({ location: 'Lagos', workMode, searchLocation: 'Lagos', searchMode: 'LOCAL' }))), ['NO', 'YES']);

  // "Anywhere" widens what is found, never what is sent without asking; and with no country known nothing is sent.
  const job = [{ location: 'Remote - US', workMode: 'REMOTE', searchLocation: 'Anywhere' }];
  assert.deepEqual(await scoring.placeMatches(userId, tenantId, job), ['NO']);
  await store.execute('DELETE FROM resume_profiles');
  assert.deepEqual(await scoring.placeMatches(userId, tenantId, job), ['UNCLEAR']);
  store.close();
});

test('the runtime asks for a submit run when allowed, and falls back to a fill when a submit gate says no', async () => {
  const modes: string[] = [];
  let refuse: PrefillError | null = null;
  const pipeline = createPipelineService({} as never, {
    scoring: {} as never, instantApply: { createIntake: async () => { throw new Error('unused'); }, getSession: async () => ({ sourceUrl: 'https://jobs.lever.co/acme/1' }) } as never,
    candidateProfiles: { getSessionProfile: async () => ({}), selectForSession: async () => {} } as never, billing: { assertWithinLimit: async () => {} } as never,
    prefill: { request: async (input: { mode?: string; submitConsent?: unknown }) => {
      modes.push(`${input.mode}:${input.submitConsent}`);
      if (input.mode === 'SUBMIT' && refuse) throw refuse;
      return { record: { id: `run-${modes.length}` }, created: true } as never;
    } },
  }, {});
  const fill = (submit: boolean) => (pipeline as unknown as { deps: PipelineDeps }).deps.fill({ userId: 'u', tenantId: 't', sessionId: 's', profileId: 'p', idempotencyKey: 'k', submit });
  assert.deepEqual(await fill(true), { prefillId: 'run-1', submitted: true });
  refuse = new PrefillError('Automatic submission is turned off on this server.', 'PREFILL_DISABLED');
  assert.deepEqual(await fill(true), { prefillId: 'run-3', submitted: false });
  refuse = new PrefillError('Already submitted.', 'CONFLICT');
  assert.deepEqual(await fill(true), { prefillId: 'run-5', submitted: false });
  assert.deepEqual(await fill(false), { prefillId: 'run-6', submitted: false });
  assert.deepEqual(modes, ['SUBMIT:true', 'SUBMIT:true', 'REHEARSAL:false', 'SUBMIT:true', 'REHEARSAL:false', 'REHEARSAL:false']);
  // Any other error is not a gate answer, so it is not hidden behind a fill.
  refuse = new PrefillError('bad', 'VALIDATION');
  await assert.rejects(fill(true), /bad/);
});
