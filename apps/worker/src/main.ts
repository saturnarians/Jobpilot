import { randomUUID } from 'node:crypto';
import { ApiPersistence } from '../../../packages/persistence/src/api-persistence.ts';
import { purgeAgentRuns, recordAgentRun } from '../../../packages/agents/src/agent-service.ts';
import { MatchCoach } from '../../../packages/scoring/src/match-coach.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { openDatabase } from '../../../packages/persistence/src/open-database.ts';
import { InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import type { JobExtractionResult } from '../../../packages/extraction/src/job-posting-extractor.ts';
import { createPageJudge } from '../../../packages/extraction/src/page-kind.ts';
import { aiFromEnv, answerCacheFor } from '../../../packages/composition/src/ai-runtime.ts';
import { createPrefillRuntime } from '../../../packages/composition/src/prefill-runtime.ts';
import { createPipelineService, createScoringService } from '../../../packages/composition/src/scoring-runtime.ts';
import { createAccountRuntime } from '../../../packages/composition/src/account-runtime.ts';
import { CvStorageService } from '../../../packages/storage/src/cv-storage.ts';
import { readRetentionDays, SearchChatService } from '../../../packages/search-chat/src/search-chat-service.ts';
import { Heartbeats, LoopTracker, pingHeartbeatUrl, readHeartbeatUrl } from '../../../packages/observability/src/heartbeats.ts';
import { heartbeatName, parseWorkerRoles } from '../../../packages/observability/src/worker-roles.ts';
import { errorReporterFromEnv } from '../../../packages/observability/src/errors.ts';
import { tracerFromEnv } from '../../../packages/observability/src/traces.ts';
import { createRemoteApplyRuntime } from '../../../packages/composition/src/remote-apply-runtime.ts';
import { TelegramBotApi } from '../../../packages/telegram/src/telegram-api.ts';
import { emailSenderFromEnv } from '../../../packages/email/src/email-sender.ts';
import { DailyDigest } from '../../../packages/email/src/daily-digest.ts';
import { vectorSearchFromEnv } from '../../../packages/vector-search/src/embedder.ts';
import { embedWaitingJobs, VectorIndex } from '../../../packages/vector-search/src/vector-index.ts';

const pollMs = readBoundedInteger(process.env.JOBPILOT_WORKER_POLL_MS, 1_000, 100, 30_000);
// Which loops this process runs (docs/operations/worker-roles.md): all by default; e.g. only "ai" or only "browser".
const roles = parseWorkerRoles(process.env.JOBPILOT_WORKER_ROLES);
const runs = (role: typeof roles[number]) => roles.includes(role);
const heartbeatService = heartbeatName(roles);
const workerId = 'instant-apply:' + randomUUID();
const store = await openDatabase();
const testFixture = process.env.NODE_ENV === 'test' && process.env.JOBPILOT_TEST_INSTANT_APPLY_FIXTURE === '1';
let failOnceAttempts = 0;

// One model for scoring and pasted links; its daily budget is shared with the API (docs/operations/ai-budget.md).
const generation = aiFromEnv(store);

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
} : { askPageKind: createPageJudge(generation, answerCacheFor(store)) });

// Prefill rehearsals run here too; the API only queues them. Each lane is one Chrome.
const prefillRuntime = createPrefillRuntime(store);
const prefill = prefillRuntime.service;

// Parallelism (docs/features/pipeline.md). Extraction is network-bound and light; each prefill lane is a whole Chrome.
const extractionLanes = readBoundedInteger(process.env.JOBPILOT_WORKER_CONCURRENCY, 2, 1, 16);
const browserLanes = readBoundedInteger(process.env.JOBPILOT_PREFILL_CONCURRENCY, 1, 1, 8);
// Users scored at once. Scoring mostly waits for AI answers; a model on this machine usually answers one request at a time,
// so more lanes there would only make requests time out.
const scoringLanes = readBoundedInteger(process.env.JOBPILOT_SCORING_CONCURRENCY || undefined, ['ollama', 'llamacpp'].includes(process.env.JOBPILOT_LLM_FIND_PROVIDER?.trim() || process.env.JOBPILOT_LLM_PROVIDER || '') ? 1 : 4, 1, 16);
// --once: drain everything that is ready now, then exit (for cron or a manual run). The default runs continuously.
const once = process.argv.includes('--once');

// Recommendations (docs/features/recommendations.md): each user with an active saved search is re-scored every
// JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES (default 360; 0 turns the background pass off).
const recommendationIntervalMs = readBoundedInteger(process.env.JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES, 360, 0, 10_080) * 60_000;
const scoring = createScoringService(store, prefillRuntime.resumes, generation);
const { billing } = createAccountRuntime(store, { applicationAnswers: prefillRuntime.applicationAnswers, cvStorage: new CvStorageService(store) });
// The pipeline only acts for saved searches whose owner turned it on.
const pipeline = createPipelineService(store, { scoring, instantApply: service, prefill, candidateProfiles: prefillRuntime.candidateProfiles, billing });
// Search chat history is deleted after its retention period (docs/features/search-chat.md). Purge needs no model.
const searchChats = new SearchChatService(store, { scoring, generation: null, retentionDays: readRetentionDays() });
let lastChatPurge = 0;
// Match coach (docs/features/match-coach.md): hourly, suggests one search change to users with no matches for a week.
const matchCoach = new MatchCoach(store, scoring, new ApiPersistence(store));
let lastCoachSweep = 0;

// Monitoring (docs/operations/monitoring.md): a heartbeat every 30 s with each loop's last progress. The outside
// dead-man's-switch URL is pinged only while every loop is making progress, so a stuck loop also raises an alert.
// A loop counts as stuck after 15 minutes without finishing an iteration (a form fill takes at most a few minutes).
const heartbeats = new Heartbeats(store);
const loops = new LoopTracker(readBoundedInteger(process.env.JOBPILOT_WORKER_LOOP_STALE_MINUTES, 15, 2, 240) * 60_000);
const heartbeatUrl = readHeartbeatUrl('JOBPILOT_HEARTBEAT_URL_WORKER');
// Docker's health check reads this file's age (deploy/compose.production.yml); the worker has no HTTP port to probe.
const healthFile = process.env.JOBPILOT_WORKER_HEALTH_FILE;
const errorReporter = await errorReporterFromEnv('worker');
const tracer = tracerFromEnv('worker');

/** One trace span per task (named by the task, never by a job, user or URL). Idle polls, where `didWork` is false, are not sent. */
async function traced<T>(name: string, run: () => Promise<T>, didWork: (result: T) => boolean = Boolean): Promise<T> {
  const end = tracer.start(name);
  try {
    const result = await run();
    if (didWork(result)) end({});
    return result;
  } catch (error) { end({ failed: true }); throw error; }
}
const workerStartedAt = new Date().toISOString();

// Remote apply (docs/features/remote-apply.md): job links from Telegram or MCP clients move through read → fill →
// review → approved submit here. The Telegram bot is optional (JOBPILOT_TELEGRAM_BOT_TOKEN).
const { remoteApply, telegram } = createRemoteApplyRuntime(store, { instantApply: service, candidateProfiles: prefillRuntime.candidateProfiles, prefill, billing,
  executionSettings: prefillRuntime.executionSettings, onError: (error) => failed('remote_apply_failed', error) });
let lastInboxPurge = 0;
// The daily email about waiting jobs (docs/features/daily-digest.md); off when no email delivery is configured.
const emailSender = emailSenderFromEnv(process.env, process.env.NODE_ENV === 'production');
const digest = emailSender ? new DailyDigest(store, emailSender, process.env.APP_ORIGIN || 'http://127.0.0.1:3000') : null;
let lastDigestSweep = 0;

let stopping = false;
// Every idle wait ends at once on SIGTERM/SIGINT, so a deploy never waits out a 30 s sleep (Docker kills after 10 s).
const stopController = new AbortController();
const stop = () => { stopping = true; stopController.abort(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const sleep = (ms: number) => delay(ms, undefined, { signal: stopController.signal }).catch(() => undefined);

function log(level: 'info' | 'error', event: string, fields: Record<string, string | number> = {}) {
  process.stdout.write(JSON.stringify({ level, at: new Date().toISOString(), service: 'worker', event, workerId, ...fields }) + '\n');
}
// Never log job URLs, page content, credentials, or raw provider error messages.
const failed = (event: string, error: unknown) => {
  log('error', event, { errorClass: error instanceof Error ? error.name : 'UnknownError' });
  errorReporter.capture(error, event.replace(/_failed$/, ''));
};

async function heartbeatLoop(): Promise<void> {
  let lastPing = 0;
  while (!stopping) {
    const { loops: progress, stale } = loops.snapshot();
    try {
      await heartbeats.beat(heartbeatService, workerId, workerStartedAt, { roles, loops: progress, stale, extractionLanes, browserLanes, scoringLanes });
      if (healthFile) await writeFile(healthFile, '');
    }
    catch (error) { failed('heartbeat_failed', error); }
    if (stale.length) log('error', 'worker_loops_stale', { loops: stale.join(',') });
    else if (heartbeatUrl && Date.now() - lastPing >= 60_000 && await pingHeartbeatUrl(heartbeatUrl)) lastPing = Date.now();
    await sleep(30_000);
  }
}

/** One extraction lane: claims intake items until none are ready, then waits (or returns, with --once). */
async function extractionLane(lane: number): Promise<void> {
  const owner = `${workerId}:${lane}`;
  while (!stopping) {
    loops.tick(`extraction-${lane}`);
    try {
      if (await traced('extract', () => service.processOne(owner))) continue;
      if (once) return;
      await sleep(pollMs);
    } catch (error) { failed('extraction_failed', error); await sleep(Math.max(pollMs, 1_000)); }
  }
}

async function browserLoop(): Promise<void> {
  while (!stopping) {
    loops.tick('browser');
    try { await traced('prefill', () => prefill.processPending(browserLanes)); }
    catch (error) { failed('prefill_failed', error); }
    if (once) return;
    await sleep(Math.max(pollMs, 1_000));
  }
}

/** One remote-apply pass: Telegram updates in, requests forward, notifications out. True when anything happened. */
async function remoteApplyTick(): Promise<boolean> {
  let didWork = false;
  if (telegram) {
    const inbox = await telegram.inbox.processPending((update) => telegram.bot.handleUpdate(update));
    if (inbox.failed) log('error', 'telegram_updates_failed', { failed: inbox.failed });
    didWork ||= inbox.handled > 0;
  }
  const moved = await remoteApply.advance();
  didWork ||= moved > 0;
  if (telegram) didWork = (await telegram.notifier.deliverPending()) > 0 || didWork;
  if (telegram && Date.now() - lastInboxPurge > 60 * 60_000) {
    lastInboxPurge = Date.now();
    await telegram.inbox.purge();
  }
  return didWork;
}

// Hybrid search (docs/features/hybrid-search.md): embed new and changed jobs in the background, newest first,
// and drop vectors of closed jobs. Off unless JOBPILOT_VECTOR_SEARCH is set. A model that fails to load or answer
// is retried after 5 minutes; search keeps working on words alone meanwhile.
const vectorConfig = vectorSearchFromEnv();
const vectorIndex = vectorConfig ? VectorIndex.open(store) : null;
const VECTOR_BATCH = 32;

async function vectorTick(): Promise<number> {
  if (!vectorConfig || !vectorIndex) return 0;
  const embedded = await embedWaitingJobs(vectorIndex, vectorConfig.embedder, { batch: VECTOR_BATCH });
  if (embedded < VECTOR_BATCH) {
    const pruned = await vectorIndex.prune();
    if (embedded || pruned) log('info', 'job_vectors', { embedded, pruned });
  }
  return embedded;
}

async function vectorLoop(): Promise<void> {
  if (!vectorConfig) return;
  while (!stopping) {
    loops.tick('vectors');
    let embedded = 0;
    try { embedded = await traced('job_vectors', vectorTick); }
    catch (error) { failed('job_vectors_failed', error); await sleep(5 * 60_000); continue; }
    if (once && embedded < VECTOR_BATCH) return;
    await sleep(embedded === VECTOR_BATCH ? 100 : 60_000);
  }
}

async function remoteApplyLoop(): Promise<void> {
  while (!stopping) {
    loops.tick('remote-apply');
    let didWork = false;
    try { didWork = await traced('remote_apply', remoteApplyTick); }
    catch (error) { failed('remote_apply_failed', error); }
    if (once && !didWork) return;
    await sleep(didWork ? 250 : Math.max(pollMs, 1_000));
  }
}

/**
 * Local development without a public URL: the worker asks Telegram for updates (long polling) and stores them in the
 * same inbox the webhook uses. Production uses the webhook (JOBPILOT_TELEGRAM_MODE=webhook, `pnpm telegram:webhook`).
 */
async function telegramPollLoop(): Promise<void> {
  if (!telegram || telegram.config.mode !== 'polling' || !(telegram.api instanceof TelegramBotApi)) return;
  const api = telegram.api;
  // getUpdates is refused while a webhook is set; polling mode removes it (pending updates are kept).
  try { await api.deleteWebhook(); } catch (error) { failed('telegram_poll_failed', error); }
  let offset = (await telegram.inbox.lastUpdateId()) + 1;
  while (!stopping) {
    loops.tick('telegram-poll');
    try {
      const updates = await api.getUpdates(offset, 25, stopController.signal);
      for (const update of updates) { await telegram.inbox.store(update); offset = Math.max(offset, update.update_id + 1); }
    } catch (error) {
      if (stopping) return;
      failed('telegram_poll_failed', error);
      const wait = error && typeof error === 'object' && 'retryAfter' in error && typeof error.retryAfter === 'number' ? error.retryAfter * 1000 : 5_000;
      await sleep(wait);
    }
  }
}

const SCORING_RETRY_MS = 5 * 60_000;
// A pass makes at most 15 AI calls, each within the model's time limit, so 30 minutes is well past the longest one.
const SCORING_LEASE_MS = 30 * 60_000;

/**
 * One scoring lane (docs/operations/orchestration.md). Users are claimed durably in the database (scoring_claims),
 * so lanes here and in other worker-ai processes never score the same user at once, and a claim left by a crashed
 * process ends with its lease. Tenants under their fair share go first, then the user who has waited longest.
 */
async function scoringLane(lane: number, dueBefore?: number): Promise<void> {
  if (dueBefore === undefined && recommendationIntervalMs === 0) return; // background scoring is off
  const owner = `${workerId}:score-${lane}`;
  while (!stopping) {
    loops.tick(`scoring-${lane}`);
    try {
      const interval = dueBefore !== undefined ? Date.now() - dueBefore : recommendationIntervalMs;
      const due = await scoring.claimDue(owner, interval, SCORING_LEASE_MS);
      if (due) { await scoreUser(due, owner); continue; }
    } catch (error) { failed('scheduler_failed', error); }
    if (once) return;
    await sleep(Math.max(pollMs, 1_000));
  }
}

async function scoreUser({ userId, tenantId }: { userId: string; tenantId: string }, owner: string): Promise<void> {
  try {
    const result = await traced('score', () => scoring.runPass(userId, tenantId), () => true);
    if (result.searches) await recordAgentRun(store, 'scorer', userId, `Checked ${result.candidates} job${result.candidates === 1 ? '' : 's'}, queued ${result.queued}`);
    log('info', 'recommendations_pass', { candidates: result.candidates, reused: result.reused, ai: result.aiScored, aiFromCache: result.aiReused, rules: result.rulesScored,
      queued: result.queued, aiStopped: result.aiStoppedBecause ?? 'none' });
    await scoring.releaseClaim(userId, owner);
  } catch (error) {
    failed('scheduler_failed', error);
    await scoring.releaseClaim(userId, owner, SCORING_RETRY_MS).catch(() => undefined);
  }
}

/** The pipeline and hourly housekeeping. Nothing here waits for a model, a web page or a browser: those have their own lanes. */
async function schedulerTick(): Promise<boolean> {
  let didWork = false;
  if (Date.now() - lastChatPurge > 60 * 60_000) {
    lastChatPurge = Date.now();
    const purged = await searchChats.purgeExpired();
    await purgeAgentRuns(store);
    await answerCacheFor(store).purgeExpired?.();
    if (purged) log('info', 'search_chats_purged', { chats: purged });
  }
  if (Date.now() - lastCoachSweep > 60 * 60_000) {
    lastCoachSweep = Date.now();
    const sweep = await matchCoach.sweep();
    if (sweep.offered || sweep.expired) log('info', 'match_coach_sweep', sweep);
  }
  if (digest && Date.now() - lastDigestSweep > 60 * 60_000) {
    lastDigestSweep = Date.now();
    const result = await digest.sendDue().catch((error) => { failed('daily_digest_failed', error); return null; });
    if (result && (result.sent || result.failed)) log(result.failed ? 'error' : 'info', 'daily_digest_sweep', result);
  }
  for (const user of await pipeline.usersWithWork()) {
    // One user's failure must not stop the users after them.
    const result = await traced('pipeline_advance', () => pipeline.advance(user.userId, user.tenantId), (done) => Boolean(done.prepared || done.fillsRequested)).catch((error) => { failed('scheduler_failed', error); return null; });
    if (result && (result.prepared || result.fillsRequested)) {
      didWork = true;
      log('info', 'pipeline_advanced', { prepared: result.prepared, fills: result.fillsRequested, skipped: result.skipped, stopped: result.stoppedBecause ?? 'none' });
    }
  }
  return didWork;
}

async function schedulerLoop(): Promise<void> {
  while (!stopping) {
    loops.tick('scheduler');
    let didWork = false;
    try { didWork = await schedulerTick(); }
    catch (error) { failed('scheduler_failed', error); }
    await sleep(didWork ? pollMs : 30_000);
  }
}

/** --once: score and queue → read job pages → request fills → run browsers, then exit. */
async function runOnce(): Promise<void> {
  const startedAt = Date.now();
  const score = () => Promise.all(Array.from({ length: scoringLanes }, (_, lane) => scoringLane(lane, startedAt)));
  const drainScheduler = async () => { while (!stopping && await schedulerTick().catch((error) => { failed('scheduler_failed', error); return false; })) { /* more work */ } };
  await score();
  await drainScheduler();
  await Promise.all(Array.from({ length: extractionLanes }, (_, lane) => extractionLane(lane)));
  await drainScheduler();
  await browserLoop();
  // Remote apply: move requests forward after the browsers ran, then once more for submits queued meanwhile.
  await remoteApplyLoop();
  await vectorLoop();
}

async function main() {
  log('info', 'worker_started', { roles: roles.join(','), pollMs, extractionLanes, browserLanes, scoringLanes, once: once ? 1 : 0, telegram: telegram ? telegram.config.mode : 'off', vectors: vectorConfig ? vectorConfig.embedder.model : 'off' });
  try {
    if (once) await runOnce();
    else await Promise.all([
      heartbeatLoop(),
      ...(runs('pages') ? Array.from({ length: extractionLanes }, (_, lane) => extractionLane(lane)) : []),
      ...(runs('ai') ? [...Array.from({ length: scoringLanes }, (_, lane) => scoringLane(lane)), vectorLoop()] : []),
      ...(runs('browser') ? [browserLoop(), remoteApplyLoop()] : []),
      ...(runs('scheduler') ? [schedulerLoop(), telegramPollLoop()] : []),
    ]);
    log('info', 'worker_stopping');
  } finally {
    await Promise.all([errorReporter.flush(), tracer.flush()]);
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
