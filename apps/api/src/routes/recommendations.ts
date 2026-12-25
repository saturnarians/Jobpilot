/**
 * Routes: saved searches, recommendations and the application queue (docs/features/recommendations.md).
 * Each function returns NEXT when the request is not one of its routes.
 */
import { countryName } from '../../../../packages/matching/src/places.ts';
import { PIPELINE_CONSENT, PIPELINE_CONSENT_VERSION, ScoringError, type QueueStatus } from '../../../../packages/scoring/src/scoring-service.ts';
import { enabledPrefillAdapters } from '../../../../packages/browser-prefill/src/prefill-rehearsal.ts';
import { autopilotFlagsFromEnv } from '../../../../packages/browser-prefill/src/autopilot.ts';
import { aiToday, candidateProfiles, enableInlineTestWorker, executionSettings, instantApply, matchCoach, pipeline, pipelineCaps, scoring } from '../composition.ts';
import { boundedInteger, rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { logger } from '../http/log.ts';

const QUEUE_STATUSES: QueueStatus[] = ['QUEUED', 'PREPARING', 'READY', 'APPROVED', 'DISMISSED', 'FAILED'];

export async function recommendationRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const path = url.pathname;
  if (!path.startsWith('/api/v1/saved-searches') && !path.startsWith('/api/v1/recommendations') && !path.startsWith('/api/v1/queue')
    && path !== '/api/v1/pipeline' && !path.startsWith('/api/v1/match-suggestions')) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Recommendations require an authenticated account.' } });

  try {
    if (path === '/api/v1/saved-searches' && method === 'GET') {
      // home: the country a search without a location looks in, by name.
      const [home] = await scoring.home(userId, tenantId);
      return send(response, 200, { data: await scoring.listSearches(userId, tenantId), home: home ? countryName(home.country) : null });
    }
    if (path === '/api/v1/saved-searches' && method === 'POST') {
      return send(response, 201, { data: await scoring.createSearch(userId, tenantId, await readJson(request)) });
    }
    const searchMatch = path.match(/^\/api\/v1\/saved-searches\/([0-9a-f-]{36})$/i);
    if (searchMatch && method === 'PATCH') return send(response, 200, { data: await scoring.updateSearch(userId, tenantId, searchMatch[1], await readJson(request)) });
    // Pipeline opt-ins for one search; turning a step on needs the consent shown by GET /api/v1/pipeline.
    const automationMatch = path.match(/^\/api\/v1\/saved-searches\/([0-9a-f-]{36})\/automation$/i);
    if (automationMatch && method === 'PUT') {
      const body = await readJson(request);
      const ownsProfile = async (profileId: string) => Boolean(await candidateProfiles.get(userId, tenantId, profileId).catch(() => null));
      // The submit gate checks the mode again on every run; asking here says why up front instead of filling forever.
      if (body.autoSubmit === true && (await executionSettings.getPreference(userId, tenantId)).mode !== 'AUTONOMOUS') {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Set "Who presses Submit" to "Let JobPilot submit for me" first (Automation page).' } });
      }
      return send(response, 200, { data: await scoring.setAutomation(userId, tenantId, automationMatch[1], body, ownsProfile) });
    }
    if (searchMatch && method === 'DELETE') {
      await scoring.deleteSearch(userId, tenantId, searchMatch[1]);
      return send(response, 200, { data: { deleted: true } });
    }

    // Match coach (docs/features/match-coach.md): the user's open suggestion; Apply changes the search, No thanks doesn't.
    if (path === '/api/v1/match-suggestions' && method === 'GET') return send(response, 200, { data: await matchCoach.pending(userId, tenantId) });
    const suggestionMatch = path.match(/^\/api\/v1\/match-suggestions\/([0-9a-f-]{36})\/(accept|dismiss)$/i);
    if (suggestionMatch && method === 'POST') {
      if (suggestionMatch[2] === 'accept') return send(response, 200, { data: { search: await matchCoach.accept(userId, tenantId, suggestionMatch[1]) } });
      await matchCoach.dismiss(userId, tenantId, suggestionMatch[1]);
      return send(response, 200, { data: { dismissed: true } });
    }

    if (path === '/api/v1/recommendations' && method === 'GET') {
      const minScore = boundedInteger(url.searchParams.get('minScore'), 7, 1, 10);
      const limit = boundedInteger(url.searchParams.get('limit'), 20, 1, 50);
      const offset = boundedInteger(url.searchParams.get('offset'), 0, 0, 10_000);
      const { rows, total } = await scoring.recommendations(userId, tenantId, { minScore, limit, offset });
      return send(response, 200, { data: rows, aiToday: await aiToday(userId), pagination: { limit, offset, total, hasMore: offset + rows.length < total } });
    }
    // Runs a pass now instead of waiting for the worker. AI calls inside it still count toward the daily cap.
    if (path === '/api/v1/recommendations/refresh' && method === 'POST') {
      if (!await rateLimit(response, `recommendations-refresh:${tenantId}:${userId}`, 3, 10 * 60_000)) return;
      const body = await readJson(request);
      const minScore = body.minScore === undefined ? undefined : boundedInteger(String(body.minScore), 7, 1, 10);
      return send(response, 200, { data: await scoring.runPass(userId, tenantId, { minScore, aiPerPass: 15 }) });
    }

    if (path === '/api/v1/pipeline' && method === 'GET') {
      const [prepared, fills, submits] = await Promise.all([pipeline.preparedToday(userId, tenantId), pipeline.fillsToday(userId, tenantId), pipeline.submitsToday(userId, tenantId)]);
      const flags = autopilotFlagsFromEnv();
      const enabled = enabledPrefillAdapters();
      return send(response, 200, { data: {
        consent: { version: PIPELINE_CONSENT_VERSION, ...PIPELINE_CONSENT },
        caps: pipelineCaps, today: { prepared, fills, submits },
        // Sites where JobPilot may press Submit itself; sites it does not recognise never are (prefill-service.ts).
        submitPortals: flags.submit ? [...enabled].filter((id) => id !== 'generic-rehearsal' && flags.submitAdapters.has(id)).map((id) => id.replace(/-rehearsal$/, '')) : [],
        // Forms this server can fill; other jobs stop at READY for the user to apply by hand or with the extension.
        fillPortals: [...enabledPrefillAdapters()].map((id) => id.replace(/-rehearsal$/, '')),
      } });
    }

    // Up to 50 jobs at once. Prepare shares the daily cap with the pipeline; each item reports its own result.
    if (path === '/api/v1/queue/bulk' && method === 'POST') {
      if (!await rateLimit(response, `queue-bulk:${tenantId}:${userId}`, 10, 60_000)) return;
      const body = await readJson(request);
      const action = body.action;
      const jobIds = Array.isArray(body.jobIds) ? [...new Set(body.jobIds.filter((id): id is string => typeof id === 'string' && id.length <= 200))] : [];
      if (!['prepare', 'approve', 'dismiss'].includes(String(action))) return send(response, 400, { error: { code: 'VALIDATION', message: 'action must be prepare, approve or dismiss.' } });
      if (!jobIds.length || jobIds.length > 50) return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose between 1 and 50 jobs.' } });
      const consent = body.consent as Record<string, unknown> | undefined;
      if (action === 'prepare' && (!consent || consent.processJobPage !== true || consent.policyVersion !== '1')) {
        return send(response, 400, { error: { code: 'CONSENT_REQUIRED', message: 'Confirm that JobPilot may retrieve and extract these public job pages.' } });
      }
      let prepareLeft = action === 'prepare' ? pipelineCaps.preparePerDay - await pipeline.preparedToday(userId, tenantId) : 0;
      const results: Array<{ jobId: string; ok: boolean; status?: string; error?: string }> = [];
      for (const jobId of jobIds) {
        try {
          if (action === 'dismiss') { await scoring.dismiss(userId, tenantId, jobId); results.push({ jobId, ok: true, status: 'DISMISSED' }); continue; }
          if (action === 'approve') {
            const ok = await scoring.approve(userId, tenantId, jobId);
            results.push(ok ? { jobId, ok, status: 'APPROVED' } : { jobId, ok, error: 'NOT_READY' });
            continue;
          }
          const queued = await scoring.queuedJob(userId, tenantId, jobId);
          if (!queued || !['QUEUED', 'FAILED'].includes(queued.status)) { results.push({ jobId, ok: false, error: queued ? 'ALREADY_PREPARED' : 'NOT_FOUND' }); continue; }
          if (prepareLeft <= 0) { results.push({ jobId, ok: false, error: 'DAILY_CAP' }); continue; }
          const sourceUrl = queued.applyUrl ?? queued.sourceUrl;
          if (!sourceUrl) { results.push({ jobId, ok: false, error: 'NO_URL' }); continue; }
          const intake = await instantApply.createIntake(userId, tenantId, sourceUrl, `queue:${jobId}:${queued.status === 'FAILED' ? Date.now() : 'first'}`, '1');
          await scoring.markPreparing(userId, tenantId, jobId, intake.session.id);
          prepareLeft--;
          results.push({ jobId, ok: true, status: 'PREPARING' });
        } catch (error) {
          if (error instanceof ScoringError) results.push({ jobId, ok: false, error: error.code });
          // The extractor refuses some URLs (not public HTTPS, blocked host); that fails this job only.
          else if (action === 'prepare') results.push({ jobId, ok: false, error: 'PREPARE_REJECTED' });
          else throw error;
        }
      }
      if (action === 'prepare' && enableInlineTestWorker && results.some((item) => item.ok)) {
        setImmediate(() => { void instantApply.processPending().catch(() => logger.error('Instant Apply worker failed to claim work.')); });
      }
      return send(response, 200, { data: { results, succeeded: results.filter((item) => item.ok).length } });
    }

    // "Score these with AI" on the jobs page: the listed jobs (up to 50), within the daily AI cap. Nothing is queued.
    if (path === '/api/v1/recommendations/score' && method === 'POST') {
      if (!await rateLimit(response, `recommendations-score:${tenantId}:${userId}`, 6, 10 * 60_000)) return;
      const body = await readJson(request);
      if (!Array.isArray(body.jobIds) || !body.jobIds.length || body.jobIds.length > 50) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Send between 1 and 50 job ids.' } });
      }
      return send(response, 200, { data: await scoring.scoreJobs(userId, tenantId, body.jobIds as string[]) });
    }

    if (path === '/api/v1/queue' && method === 'GET') {
      const requested = (url.searchParams.get('status') ?? '').toUpperCase().split(',').filter(Boolean);
      if (requested.some((status) => !QUEUE_STATUSES.includes(status as QueueStatus))) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'status is not recognized.' } });
      }
      const rows = await scoring.queue(userId, tenantId, requested.length ? requested as QueueStatus[] : undefined);
      return send(response, 200, { data: rows, counts: await scoring.counts(userId, tenantId) });
    }
    const queueAction = path.match(/^\/api\/v1\/queue\/([^/]+)\/(dismiss|prepare|approve)$/);
    if (queueAction && method === 'POST') {
      const jobId = decodeURIComponent(queueAction[1]);
      if (queueAction[2] === 'dismiss') {
        await scoring.dismiss(userId, tenantId, jobId);
        return send(response, 200, { data: { jobId, status: 'DISMISSED' } });
      }
      if (queueAction[2] === 'approve') {
        if (!await scoring.approve(userId, tenantId, jobId)) return send(response, 409, { error: { code: 'NOT_READY', message: 'Only a ready application can be approved.' } });
        return send(response, 200, { data: { jobId, status: 'APPROVED' } });
      }
      // prepare: the same consent and extraction as Instant Apply, started from the queue.
      if (!await rateLimit(response, `instant-apply:${tenantId}:${userId}`, 10, 60_000)) return;
      const body = await readJson(request);
      const consent = body.consent as Record<string, unknown> | undefined;
      if (!consent || consent.processJobPage !== true || consent.policyVersion !== '1') {
        return send(response, 400, { error: { code: 'CONSENT_REQUIRED', message: 'Confirm that JobPilot may retrieve and extract this public job page.' } });
      }
      const queued = await scoring.queuedJob(userId, tenantId, jobId);
      if (!queued) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'That job is not in your queue.' } });
      if (!['QUEUED', 'FAILED'].includes(queued.status)) return send(response, 409, { error: { code: 'ALREADY_PREPARED', message: 'This application is already being prepared.' } });
      const sourceUrl = queued.applyUrl ?? queued.sourceUrl;
      if (!sourceUrl) return send(response, 409, { error: { code: 'NO_URL', message: 'This job has no page to prepare from.' } });
      // A retry after FAILED needs a new key; otherwise the earlier failed session would be returned.
      const intake = await instantApply.createIntake(userId, tenantId, sourceUrl, `queue:${jobId}:${queued.status === 'FAILED' ? Date.now() : 'first'}`, '1');
      if (intake.created && enableInlineTestWorker) setImmediate(() => { void instantApply.processPending().catch(() => logger.error('Instant Apply worker failed to claim work.')); });
      await scoring.markPreparing(userId, tenantId, jobId, intake.session.id);
      return send(response, 202, { data: { jobId, status: 'PREPARING', sessionId: intake.session.id } });
    }
  } catch (error) {
    if (error instanceof ScoringError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'LIMIT' ? 409 : 400;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    throw error;
  }
  return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
}
