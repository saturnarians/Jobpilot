/**
 * Routes: saved searches, recommendations and the application queue (docs/features/recommendations.md).
 * Each function returns NEXT when the request is not one of its routes.
 */
import { ScoringError, type QueueStatus } from '../../../../packages/scoring/src/scoring-service.ts';
import { instantApply, scoring, enableInlineTestWorker } from '../composition.ts';
import { boundedInteger, rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

const QUEUE_STATUSES: QueueStatus[] = ['QUEUED', 'PREPARING', 'READY', 'APPROVED', 'DISMISSED', 'FAILED'];

export async function recommendationRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const path = url.pathname;
  if (!path.startsWith('/api/v1/saved-searches') && !path.startsWith('/api/v1/recommendations') && !path.startsWith('/api/v1/queue')) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Recommendations require an authenticated account.' } });

  try {
    if (path === '/api/v1/saved-searches' && method === 'GET') return send(response, 200, { data: await scoring.listSearches(userId, tenantId) });
    if (path === '/api/v1/saved-searches' && method === 'POST') {
      return send(response, 201, { data: await scoring.createSearch(userId, tenantId, await readJson(request)) });
    }
    const searchMatch = path.match(/^\/api\/v1\/saved-searches\/([0-9a-f-]{36})$/i);
    if (searchMatch && method === 'PATCH') return send(response, 200, { data: await scoring.updateSearch(userId, tenantId, searchMatch[1], await readJson(request)) });
    if (searchMatch && method === 'DELETE') {
      await scoring.deleteSearch(userId, tenantId, searchMatch[1]);
      return send(response, 200, { data: { deleted: true } });
    }

    if (path === '/api/v1/recommendations' && method === 'GET') {
      const minScore = boundedInteger(url.searchParams.get('minScore'), 7, 1, 10);
      const limit = boundedInteger(url.searchParams.get('limit'), 20, 1, 50);
      const offset = boundedInteger(url.searchParams.get('offset'), 0, 0, 10_000);
      const { rows, total } = await scoring.recommendations(userId, tenantId, { minScore, limit, offset });
      return send(response, 200, { data: rows, pagination: { limit, offset, total, hasMore: offset + rows.length < total } });
    }
    // Runs a pass now instead of waiting for the worker. AI calls inside it still count toward the daily cap.
    if (path === '/api/v1/recommendations/refresh' && method === 'POST') {
      if (!await rateLimit(response, `recommendations-refresh:${tenantId}:${userId}`, 3, 10 * 60_000)) return;
      const body = await readJson(request);
      const minScore = body.minScore === undefined ? undefined : boundedInteger(String(body.minScore), 7, 1, 10);
      return send(response, 200, { data: await scoring.runPass(userId, tenantId, { minScore, aiPerPass: 15 }) });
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
      if (intake.created && enableInlineTestWorker) setImmediate(() => { void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.')); });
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
