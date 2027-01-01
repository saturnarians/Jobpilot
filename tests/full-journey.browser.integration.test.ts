/**
 * The whole job hunt, start to finish, on a fake employer (tests/support/journey-site.ts). Nothing leaves the machine.
 *
 *   real Python collector → jobs table → real matching and scoring → the user's queue → real job-page extraction
 *   → tailored CV and cover letter (rules, no AI key) → real Chrome fills the Lever-style form → submit
 *
 * Twice: with the user (every fill waits; only the fill they approve is sent) and on Autopilot (only the clear match
 * is sent, once; a match whose place is unclear is filled and waits). Each step checks that it got what the
 * previous step produced, because those handovers are what the separate unit tests cannot see.
 * Skipped without Chrome. See docs/operations/testing.md#the-full-journey-test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { openDatabase } from '../packages/persistence/src/open-database.ts';
import { freshTestDatabase, testPostgresUrl } from './support/test-postgres.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { extractJobPostingFromHtml } from '../packages/extraction/src/job-posting-extractor.ts';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { createPrefillRuntime } from '../packages/composition/src/prefill-runtime.ts';
import { createPipelineService, createScoringService } from '../packages/composition/src/scoring-runtime.ts';
import { createAccountRuntime } from '../packages/composition/src/account-runtime.ts';
import { CvStorageService } from '../packages/storage/src/cv-storage.ts';
import { PIPELINE_CONSENT_VERSION } from '../packages/scoring/src/scoring-service.ts';
import { JOBS, PUBLIC_ORIGIN, publicUrl, redirectingSession, startJourneySite, type JourneySite } from './support/journey-site.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const python = [process.env.JOBPILOT_PYTHON, 'python3'].find(Boolean)!;
const ROOT = resolve(import.meta.dirname, '..');
const [backend, remoteSomewhere, usOnly, pastry] = JOBS as [typeof JOBS[0], typeof JOBS[0], typeof JOBS[0], typeof JOBS[0]];
const CONSENT = { version: PIPELINE_CONSENT_VERSION, prepare: true, fill: true };

/** The collector exactly as it runs on a server: its own process and its own code, writing the shared database file. */
async function collect(site: JourneySite, database: Record<string, string>): Promise<string> {
  const { stdout } = await promisify(execFile)(python, ['-m', 'jobpilot_collector.cli'], {
    cwd: join(ROOT, 'services', 'collector'), timeout: 60_000,
    env: { ...process.env, ...database, JOBPILOT_FEED_URL: site.feedUrl, JOBPILOT_FEED_SOURCE_ID: 'lever-acme', JOBPILOT_FEED_NAME: 'Acme',
      JOBPILOT_FEED_ALLOWED_HOSTS: '127.0.0.1', JOBPILOT_FEED_PERMISSION_BASIS: 'Test feed served on this machine', JOBPILOT_FEED_ATTRIBUTION: 'Acme (test)',
      JOBPILOT_FEED_TERMS_URL: `${site.base}/terms`, JOBPILOT_FEED_TERMS_REVIEWED_AT: '2026-12-01T00:00:00Z',
      JOBPILOT_SOURCE_ENABLED: 'true', JOBPILOT_ALLOW_LOOPBACK_HTTP: '1' },
  });
  return stdout;
}

async function journey(t: test.TestContext, autopilot: boolean) {
  const site = await startJourneySite();
  t.after(() => site.close());
  // One database for the collector and everything else: a new SQLite file, or a new PostgreSQL database when
  // JOBPILOT_TEST_POSTGRES is set (the collector then writes to PostgreSQL too).
  const dbPath = join(mkdtempSync(join(tmpdir(), 'jobpilot-journey-')), 'jobpilot.sqlite');
  const postgres = testPostgresUrl() ? await freshTestDatabase() : null;
  const database: Record<string, string> = postgres ? { DATABASE_URL: postgres.url, JOBPILOT_DB_PATH: dbPath } : { DATABASE_URL: '', JOBPILOT_DATABASE: 'sqlite', JOBPILOT_DB_PATH: dbPath };
  const store = await openDatabase({ ...process.env, NODE_ENV: 'test', ...database }, dbPath);
  t.after(async () => { await store.close(); await postgres?.drop(); });

  // 1. Find jobs: the real collector reads the feed.
  assert.match(await collect(site, database), /'status': 'SUCCESS'.*'inserted': 4/s);
  const stored = await store.query<{ id: string; title: string; applyUrl: string }>(`SELECT id, title, apply_url AS "applyUrl" FROM jobs WHERE source_id = 'lever-acme' AND active = 1 ORDER BY title`);
  assert.deepEqual(stored.map((job) => [job.title, job.applyUrl]).sort(), JOBS.map((job) => [job.title, publicUrl(job)]).sort(), 'every posting saved with its apply link');
  const jobId = (job: typeof backend) => stored.find((row) => row.title === job.title)!.id;

  // The made-up applicant: a resume (it fills name, email and phone, and is what gets tailored) and a profile.
  const env = { NODE_ENV: 'test', JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal', JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'lever-rehearsal',
    JOBPILOT_TAILORED_APPLICATIONS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;
  const runtime = createPrefillRuntime(store, env, {
    openSession: async () => redirectingSession(await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: true, allowSubmit: true }), site.base),
    // The fake employer's public address; everything else is refused, as in production.
    isPublicUrl: async (url) => new URL(url).origin === PUBLIC_ORIGIN,
  });
  await runtime.resumes.put(userId, tenantId, {
    basics: { name: 'Ada Testwell', email: 'ada@example.com', phone: '+234 800 000 0000', label: 'Backend Engineer', location: { city: 'Lagos', countryCode: 'NG' } },
    work: [{ name: 'Example Labs', position: 'Backend Engineer', startDate: '2021-01', highlights: ['Built payment APIs in TypeScript and Node.js on PostgreSQL', 'Cut failed payouts by 40%'] }],
    skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL'] }],
  });
  const profile = await runtime.candidateProfiles.create(userId, tenantId, { name: 'Main', facts: [] });

  // 2-3. Match and score: a saved search for backend work, scored like the worker's background pass.
  const scoring = createScoringService(store, runtime.resumes, null, env);
  const search = await scoring.createSearch(userId, tenantId, { name: 'Backend', query: 'backend', minScore: 1 });
  await scoring.runPass(userId, tenantId);
  const queued = (await store.query<{ jobId: string }>(`SELECT job_id AS "jobId" FROM application_queue WHERE user_id = $1`, [userId])).map((row) => row.jobId);
  assert.deepEqual(queued.sort(), [jobId(backend), jobId(remoteSomewhere)].sort(), 'two matches');
  assert.ok(!queued.includes(jobId(usOnly)), 'the US-only job is not a match: the user lives in Nigeria');
  const scores = new Map((await store.query<{ jobId: string; score: number }>(`SELECT job_id AS "jobId", score FROM job_scores WHERE user_id = $1`, [userId])).map((row) => [row.jobId, row.score]));
  assert.ok((scores.get(jobId(backend)) ?? 0) > (scores.get(jobId(pastry)) ?? 0), `scored: backend ${scores.get(jobId(backend))}, pastry ${scores.get(jobId(pastry)) ?? 'not scored'}`);

  // Turn the pipeline on, as the user does on the Searches page.
  if (autopilot) await runtime.executionSettings.updatePreference(userId, tenantId, 'AUTONOMOUS');
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, autoFill: true, autoSubmit: autopilot, candidateProfileId: profile.id,
    consent: autopilot ? { ...CONSENT, submit: true } : CONSENT }, async (id) => id === profile.id);

  // 4-6. The worker's loop: queue and prepare matches, read their job pages, then fill (and, on Autopilot, submit).
  const instantApply = new InstantApplyService(store, {
    // Production checks the address resolves to a public IP; this site is the only "public" one here.
    validateUrl: async (value) => { const url = new URL(value); if (url.origin !== PUBLIC_ORIGIN) throw new Error('Not the test employer.'); return url; },
    extract: async (sourceUrl) => extractJobPostingFromHtml(await site.page(sourceUrl), sourceUrl),
  });
  const { billing } = createAccountRuntime(store, { applicationAnswers: runtime.applicationAnswers, cvStorage: new CvStorageService(store) });
  const pipeline = createPipelineService(store, { scoring, instantApply, prefill: runtime.service, candidateProfiles: runtime.candidateProfiles, billing }, env);
  const tick = async () => {
    await pipeline.advance(userId, tenantId);
    await instantApply.processPending();
    await pipeline.advance(userId, tenantId);
    while (await runtime.service.processPending()) { /* every queued fill */ }
  };
  await tick();

  const sessions = (await store.query<{ id: string; sourceUrl: string; status: string; jobJson: string | null }>(`SELECT id, source_url AS "sourceUrl", status,
    job_json AS "jobJson" FROM instant_apply_sessions WHERE user_id = $1 ORDER BY source_url`, [userId]))
    .map(({ jobJson, ...session }) => ({ ...session, title: jobJson ? (JSON.parse(jobJson) as { title?: string }).title ?? null : null }));
  assert.deepEqual(sessions.map((session) => session.sourceUrl).sort(), [publicUrl(backend), publicUrl(remoteSomewhere)].sort(), 'only matches are prepared, from the collector\'s links');
  for (const session of sessions) {
    assert.equal(session.status, 'EXTRACTED');
    assert.equal(session.title, JOBS.find((job) => publicUrl(job) === session.sourceUrl)!.title, 'the page read is the job that was matched');
  }
  const runs = async () => store.query<{ id: string; sessionId: string; mode: string; status: string; formUrl: string; report: string }>(`SELECT id, session_id AS "sessionId",
    mode, status, form_url AS "formUrl", report_json AS report FROM prefill_rehearsals WHERE user_id = $1 ORDER BY created_at, id`, [userId]);
  const sessionFor = (job: typeof backend) => sessions.find((session) => session.sourceUrl === publicUrl(job))!.id;
  return { site, store, runtime, userId, tenantId, tick, runs, sessionFor, jobId };
}

/** What a fill put in each field, from its report. */
function filled(report: string): Record<string, { status: string; filled: boolean }> {
  return Object.fromEntries((JSON.parse(report) as Array<{ label: string; status: string; filled: boolean }>).map((field) => [field.label.split(' ')[0]!.toLowerCase(), field]));
}

function assertApplicationFrom(body: string, job: typeof backend) {
  assert.match(body, /name="name"\r\n\r\nAda Testwell\r\n/, 'the name from the resume');
  assert.match(body, /name="email"\r\n\r\nada@example\.com\r\n/);
  assert.match(body, /name="phone"\r\n\r\n\+234 800 000 0000\r\n/);
  // Chrome labels an uploaded file by its content; what matters is that it is the tailored PDF.
  const cv = /name="resume"; filename="([^"]+)"\r\nContent-Type: [^\r]+\r\n\r\n(%PDF-[\s\S]*?)\r\n--/.exec(body);
  assert.ok(cv, 'a CV file was attached');
  assert.equal(cv[1], 'Ada Testwell CV.pdf');
  assert.match(cv[2]!, /TypeScript/, 'the CV inside is the resume, tailored to the job');
  const letter = /name="comments"\r\n\r\n([\s\S]*?)\r\n--/.exec(body)?.[1] ?? '';
  assert.match(letter, new RegExp(`${job.title} role at Acme`), 'a cover letter for this job');
  assert.doesNotMatch(letter, /\b(10 years|Kubernetes|Python)\b/, 'nothing the resume does not say');
  assert.equal(letter.match(/As Backend Engineer at Example Labs/g)?.length, 1, 'the role is named once');
}

const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 240_000 };

test('with the user: matches are filled and wait; only the fill the user approves is sent, once', browser, async (t) => {
  const { site, runtime, userId, tenantId, runs, sessionFor } = await journey(t, false);

  const fills = await runs();
  assert.deepEqual(fills.map((run) => [run.mode, run.status]), [['REHEARSAL', 'READY_FOR_REVIEW'], ['REHEARSAL', 'READY_FOR_REVIEW']], 'both matches filled, nothing left to answer');
  assert.equal(site.applications.length, 0, 'nothing is sent without the user');
  const review = fills.find((run) => run.sessionId === sessionFor(backend))!;
  assert.equal(review.formUrl, publicUrl(backend, '/apply'), 'the Lever form of the matched posting');
  const fields = filled(review.report);
  for (const name of ['full', 'email', 'phone', 'resume/cv', 'cover']) assert.equal(fields[name]?.filled, true, `${name} filled`);

  // The user reads the fill and presses Submit on the job's page.
  const approval = { userId, tenantId, sessionId: sessionFor(backend), sourceUrl: publicUrl(backend), consent: true, mode: 'SUBMIT' as const, submitConsent: true, approvedFrom: review.id };
  await runtime.service.request({ ...approval, idempotencyKey: 'approve-backend' });
  while (await runtime.service.processPending()) { /* the submit run */ }
  const submit = (await runs()).find((run) => run.mode === 'SUBMIT')!;
  assert.equal(submit.status, 'SUBMITTED', 'confirmed by the thank-you page');
  assert.deepEqual(site.applications.map((application) => application.jobId), [backend.id], 'one application, to the job approved');
  assertApplicationFrom(site.applications[0]!.body, backend);

  await assert.rejects(runtime.service.request({ ...approval, idempotencyKey: 'approve-backend-again' }), /already submitted/, 'never twice');
  assert.equal(site.applications.length, 1);
});

test('on Autopilot: the clear match is sent once; a match whose place is unclear is filled and waits; non-matches are never touched', browser, async (t) => {
  const { site, runs, sessionFor, tick } = await journey(t, true);

  const byJob = (all: Awaited<ReturnType<typeof runs>>, job: typeof backend) => all.filter((run) => run.sessionId === sessionFor(job)).map((run) => [run.mode, run.status]);
  const first = await runs();
  assert.deepEqual(byJob(first, backend), [['SUBMIT', 'SUBMITTED']], 'sent without asking, and confirmed');
  assert.deepEqual(byJob(first, remoteSomewhere), [['REHEARSAL', 'READY_FOR_REVIEW']], 'plain "Remote" may not include Nigeria: filled for the user to decide');
  assert.deepEqual(site.applications.map((application) => application.jobId), [backend.id]);
  assertApplicationFrom(site.applications[0]!.body, backend);

  // The next worker pass finds nothing new to do: no second application, no new fills.
  await tick();
  assert.equal(site.applications.length, 1, 'never twice');
  assert.equal((await runs()).length, first.length);
});
