import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStore } from '../../../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import type { JobExtractionResult } from '../../../packages/extraction/src/job-posting-extractor.ts';
import { createPrefillRuntime } from '../../../packages/composition/src/prefill-runtime.ts';
import { createPipelineService, createScoringService } from '../../../packages/composition/src/scoring-runtime.ts';
import { createAccountRuntime } from '../../../packages/composition/src/account-runtime.ts';
import { CvStorageService } from '../../../packages/storage/src/cv-storage.ts';
import { readRetentionDays, SearchChatService } from '../../../packages/search-chat/src/search-chat-service.ts';

const pollMs = readBoundedInteger(process.env.JOBPILOT_WORKER_POLL_MS, 1_000, 100, 30_000);
const workerId = 'instant-apply:' + randomUUID();
const store = new SqliteStore();
const testFixture = process.env.NODE_ENV === 'test' && process.env.JOBPILOT_TEST_INSTANT_APPLY_FIXTURE === '1';
let failOnceAttempts = 0;

const service = new InstantApplyService(store, testFixture ? {
  validateUrl: async (value) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'example.com' || url.port || url.username || url.password) {
      throw new Error('Test fixture accepts only HTTPS URLs on example.com.');
    }
    return url;
  },
  extract: async (sourceUrl): Promise<JobExtractionResult> => {
    const url = new URL(sourceUrl);
    if (url.pathname.endsWith('/always-fail')) throw new Error('TEST_FIXTURE_EXTRACTION_FAILURE');
    if (url.pathname.endsWith('/slow')) await delay(500);
    if (url.pathname.endsWith('/fail-once') && failOnceAttempts++ === 0) throw new Error('TEST_FIXTURE_TRANSIENT_FAILURE');
    return {
      method: 'JSON_LD',
      contentHash: 'worker-fixture-content-hash',
      job: {
        title: 'Fixture Platform Engineer',
        company: 'Fixture Systems Ltd',
        location: 'Remote',
        description: 'Build reliable systems from a deterministic worker fixture.',
        employmentType: 'FULL_TIME',
        datePosted: null,
        requirements: ['TypeScript services in production'],
        sourceUrl,
        finalUrl: sourceUrl,
      },
    };
  },
} : {});

// Prefill rehearsals run here too; the API only queues them. Each lane is one Chrome.
const prefillRuntime = createPrefillRuntime(store);
const prefill = prefillRuntime.service;

// Parallelism (docs/features/pipeline.md). Extraction is network-bound and light; each prefill lane is a whole Chrome.
const extractionLanes = readBoundedInteger(process.env.JOBPILOT_WORKER_CONCURRENCY, 2, 1, 16);
const browserLanes = readBoundedInteger(process.env.JOBPILOT_PREFILL_CONCURRENCY, 1, 1, 8);
// --once: drain everything that is ready now, then exit (for cron or a manual run). The default runs continuously.
const once = process.argv.includes('--once');

// Recommendations (docs/features/recommendations.md): each user with an active saved search is re-scored every
// JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES (default 360; 0 turns the background pass off).
const recommendationIntervalMs = readBoundedInteger(process.env.JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES, 360, 0, 10_080) * 60_000;
const scoring = createScoringService(store, prefillRuntime.resumes);
const { billing } = createAccountRuntime(store, { applicationAnswers: prefillRuntime.applicationAnswers, cvStorage: new CvStorageService(store) });
// The pipeline only acts for saved searches whose owner turned it on.
const pipeline = createPipelineService(store, { scoring, instantApply: service, prefill, candidateProfiles: prefillRuntime.candidateProfiles, billing });
// Search chat history is deleted after its retention period (docs/features/search-chat.md). Purge needs no model.
const searchChats = new SearchChatService(store, { scoring, generation: null, retentionDays: readRetentionDays() });
let lastChatPurge = 0;

let stopping = false;
process.once('SIGINT', () => { stopping = true; });
process.once('SIGTERM', () => { stopping = true; });

function log(level: 'info' | 'error', event: string, fields: Record<string, string | number> = {}) {
  process.stdout.write(JSON.stringify({ level, event, workerId, at: new Date().toISOString(), ...fields }) + '\n');
}
// Never log job URLs, page content, credentials, or raw provider error messages.
const failed = (event: string, error: unknown) => log('error', event, { errorClass: error instanceof Error ? error.name : 'UnknownError' });

/** One extraction lane: claims intake items until none are ready, then waits (or returns, with --once). */
async function extractionLane(lane: number): Promise<void> {
  const owner = `${workerId}:${lane}`;
  while (!stopping) {
    try {
      if (await service.processOne(owner)) continue;
      if (once) return;
      await delay(pollMs);
    } catch (error) { failed('extraction_failed', error); await delay(Math.max(pollMs, 1_000)); }
  }
}

async function browserLoop(): Promise<void> {
  while (!stopping) {
    try { await prefill.processPending(browserLanes); }
    catch (error) { failed('prefill_failed', error); }
    if (once) return;
    await delay(Math.max(pollMs, 1_000));
  }
}

/**
 * Scoring and the pipeline: one user at a time, so a slow model never starves the other loops.
 * `dueBefore` limits scoring to users last scored before that time (so --once scores each user once).
 */
async function schedulerTick(dueBefore?: number): Promise<boolean> {
  let didWork = false;
  const interval = dueBefore !== undefined ? Date.now() - dueBefore : recommendationIntervalMs;
  if (dueBefore !== undefined || interval > 0) {
    const [due] = await scoring.usersDue(interval, 1);
    if (due) {
      const result = await scoring.runPass(due.userId, due.tenantId);
      didWork = result.searches > 0;
      log('info', 'recommendations_pass', { candidates: result.candidates, reused: result.reused, ai: result.aiScored, rules: result.rulesScored,
        queued: result.queued, aiStopped: result.aiStoppedBecause ?? 'none' });
    }
  }
  if (Date.now() - lastChatPurge > 60 * 60_000) {
    lastChatPurge = Date.now();
    const purged = await searchChats.purgeExpired();
    if (purged) log('info', 'search_chats_purged', { chats: purged });
  }
  for (const user of await pipeline.usersWithWork(10)) {
    const result = await pipeline.advance(user.userId, user.tenantId);
    if (result.prepared || result.fillsRequested) {
      didWork = true;
      log('info', 'pipeline_advanced', { prepared: result.prepared, fills: result.fillsRequested, skipped: result.skipped, stopped: result.stoppedBecause ?? 'none' });
    }
  }
  return didWork;
}

async function schedulerLoop(): Promise<void> {
  while (!stopping) {
    let didWork = false;
    try { didWork = await schedulerTick(); }
    catch (error) { failed('scheduler_failed', error); }
    await delay(didWork ? pollMs : 30_000);
  }
}

/** --once: score and queue → read job pages → request fills → run browsers, then exit. */
async function runOnce(): Promise<void> {
  const startedAt = Date.now();
  const drainScheduler = async () => { while (!stopping && await schedulerTick(startedAt).catch((error) => { failed('scheduler_failed', error); return false; })) { /* more work */ } };
  await drainScheduler();
  await Promise.all(Array.from({ length: extractionLanes }, (_, lane) => extractionLane(lane)));
  await drainScheduler();
  await browserLoop();
}

async function main() {
  log('info', 'worker_started', { pollMs, extractionLanes, browserLanes, once: once ? 1 : 0 });
  try {
    if (once) await runOnce();
    else await Promise.all([...Array.from({ length: extractionLanes }, (_, lane) => extractionLane(lane)), browserLoop(), schedulerLoop()]);
    log('info', 'worker_stopping');
  } finally {
    store.close();
    log('info', 'worker_stopped');
  }
}

function readBoundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error('Worker configuration must be an integer between ' + min + ' and ' + max + '.');
  }
  return parsed;
}

main().catch((error: unknown) => {
  log('error', 'worker_fatal', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
  process.exitCode = 1;
});
