import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStore } from '../../../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import type { JobExtractionResult } from '../../../packages/extraction/src/job-posting-extractor.ts';
import { createPrefillRuntime } from '../../../packages/composition/src/prefill-runtime.ts';
import { createScoringService } from '../../../packages/composition/src/scoring-runtime.ts';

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

// Prefill rehearsals run here too (one Chrome at a time); the API only queues them.
const prefillRuntime = createPrefillRuntime(store);
const prefill = prefillRuntime.service;

// Recommendations (docs/features/recommendations.md): each user with an active saved search is re-scored every
// JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES (default 360; 0 turns the background pass off). One user per check,
// so a slow model never holds up extraction or rehearsals for long.
const recommendationIntervalMs = readBoundedInteger(process.env.JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES, 360, 0, 10_080) * 60_000;
const scoring = recommendationIntervalMs > 0 ? createScoringService(store, prefillRuntime.resumes) : null;
let nextRecommendationCheck = 0;

async function runRecommendations(): Promise<void> {
  if (!scoring || Date.now() < nextRecommendationCheck) return;
  nextRecommendationCheck = Date.now() + 60_000;
  const [due] = await scoring.usersDue(recommendationIntervalMs, 1);
  if (!due) return;
  const result = await scoring.runPass(due.userId, due.tenantId);
  if (result.searches) nextRecommendationCheck = Date.now(); // More users may be due; check again next loop.
  log('info', 'recommendations_pass', { candidates: result.candidates, reused: result.reused, ai: result.aiScored, rules: result.rulesScored,
    queued: result.queued, aiStopped: result.aiStoppedBecause ?? 'none' });
}

let stopping = false;
process.once('SIGINT', () => { stopping = true; });
process.once('SIGTERM', () => { stopping = true; });

function log(level: 'info' | 'error', event: string, fields: Record<string, string | number> = {}) {
  process.stdout.write(JSON.stringify({ level, event, workerId, at: new Date().toISOString(), ...fields }) + '\n');
}

async function main() {
  log('info', 'worker_started', { pollMs });
  try {
    while (!stopping) {
      try {
        const processed = await service.processOne(workerId);
        // Extraction first (fast); then any queued rehearsals. processPending drains the rehearsal queue and is a no-op when empty.
        await prefill.processPending();
        if (!processed) await runRecommendations();
        if (!processed) await delay(pollMs);
      } catch (error) {
        // Never log job URLs, page content, credentials, or raw provider error messages.
        log('error', 'worker_iteration_failed', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
        await delay(Math.max(pollMs, 1_000));
      }
    }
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
