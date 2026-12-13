/** Routes: prefill. Each function returns NEXT when the request is not one of its routes. */
import { PrefillError } from '../../../../packages/browser-prefill/src/prefill-service.ts';
import { candidateProfiles, instantApply, runPrefillWorker, enableInlineTestWorker, prefill, fillAccuracy } from '../composition.ts';
import { FillReviewError } from '../../../../packages/browser-prefill/src/fill-accuracy.ts';
import { boundedInteger, rateLimit, send, readJson } from '../http/http.ts';
import { withinPlan } from '../application/drafting.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function prefillRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // Prefill rehearsal: fills a server-side copy of a Greenhouse/Lever form for review. Never submits.
  const prefillRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/prefill-rehearsals(?:\/([0-9a-f-]{36})\/screenshot)?$/i);
  if (prefillRoute && ((method === 'POST' && !prefillRoute[2]) || method === 'GET')) {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(prefillRoute[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    if (method === 'GET' && prefillRoute[2]) {
      const image = await prefill.screenshot(userId, tenantId, session.id, prefillRoute[2]);
      if (!image) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Screenshot not found.' } });
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
      return response.end(image);
    }
    if (method === 'GET') {
      const run = await prefill.latest(userId, tenantId, session.id);
      return send(response, 200, { data: run ? { ...run, hasScreenshot: run.hasScreenshot && !ctx.support, review: { wrongFields: await fillAccuracy.reviewFor(userId, tenantId, run.id) } } : null });
    }
    if (session.status !== 'EXTRACTED') return send(response, 409, { error: { code: 'CONFLICT', message: 'Prefill is available after extraction completes.' } });
    if (!await candidateProfiles.getSessionProfile(userId, tenantId, session.id)) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before filling a form.' } });
    // Answering a form's questions takes a few fills per job: fill, answer, fill again, submit.
    if (!await rateLimit(response, `prefill:${tenantId}:${userId}`, 30, 60 * 60_000)) return;
    if (!await withinPlan(response, userId, tenantId, 'rehearsal')) return;
    const body = await readJson(request);
    if (ctx.support && body.mode === 'SUBMIT') return send(response, 403, { error: { code: 'SUPPORT_NOT_ALLOWED', message: 'Only the account owner can submit an application.' } });
    try {
      const idempotencyKey = request.headers['idempotency-key'];
      const result = await prefill.request({ userId, tenantId, sessionId: session.id, sourceUrl: session.sourceUrl,
        formUrl: typeof body.formUrl === 'string' && body.formUrl.trim() ? body.formUrl.trim() : null,
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : '', consent: body.consent,
        mode: body.mode === 'SUBMIT' ? 'SUBMIT' : body.mode === undefined || body.mode === 'REHEARSAL' ? 'REHEARSAL' : body.mode as never, submitConsent: body.submitConsent,
        approvedFrom: typeof body.approvedFrom === 'string' ? body.approvedFrom : null });
      if (result.created && enableInlineTestWorker) setImmediate(runPrefillWorker);
      return send(response, result.created ? 202 : 200, { data: result.record });
    } catch (error) {
      if (!(error instanceof PrefillError)) throw error;
      const statusCode = error.code === 'VALIDATION' ? 400 : error.code === 'NOT_FOUND' ? 404 : error.code === 'PREFILL_DISABLED' ? 403 : 409;
      return send(response, statusCode, { error: { code: error.code, message: error.message } });
    }
  }

  // The user's review of a finished form fill: which filled fields were wrong. Feeds the accuracy numbers.
  const reviewRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/prefill-rehearsals\/([0-9a-f-]{36})\/review$/i);
  if (reviewRoute && method === 'PUT') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const body = await readJson(request);
    try {
      return send(response, 200, { data: await fillAccuracy.review(userId, tenantId, reviewRoute[1], reviewRoute[2], body.wrongFields) });
    } catch (error) {
      if (!(error instanceof FillReviewError)) throw error;
      return send(response, error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400, { error: { code: error.code, message: error.message } });
    }
  }

  // The user's own accuracy numbers (dashboard card).
  if (url.pathname === '/api/v1/accuracy' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to see your numbers.' } });
    return send(response, 200, { data: await fillAccuracy.forUser(userId, tenantId, boundedInteger(url.searchParams.get('days'), 30, 1, 365)) });
  }

  return NEXT;
}
