/** Routes: prefill. Each function returns NEXT when the request is not one of its routes. */
import { PrefillError } from '../../../../packages/browser-prefill/src/prefill-service.ts';
import { store, candidateProfiles, instantApply, runPrefillWorker, enableInlineTestWorker, prefill } from '../composition.ts';
import { rateLimit, send, readJson } from '../http/http.ts';
import { withinPlan } from '../application/drafting.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function prefillRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, session, userId, tenantId } = ctx;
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
    if (method === 'GET') return send(response, 200, { data: await prefill.latest(userId, tenantId, session.id) });
    if (session.status !== 'EXTRACTED') return send(response, 409, { error: { code: 'CONFLICT', message: 'Prefill is available after extraction completes.' } });
    if (!await candidateProfiles.getSessionProfile(userId, tenantId, session.id)) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before filling a form.' } });
    if (!await rateLimit(response, `prefill:${tenantId}:${userId}`, 5, 60 * 60_000)) return;
    if (!await withinPlan(response, userId, tenantId, 'rehearsal')) return;
    const body = await readJson(request);
    try {
      const idempotencyKey = request.headers['idempotency-key'];
      const result = await prefill.request({ userId, tenantId, sessionId: session.id, sourceUrl: session.sourceUrl,
        formUrl: typeof body.formUrl === 'string' && body.formUrl.trim() ? body.formUrl.trim() : null,
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : '', consent: body.consent,
        mode: body.mode === 'SUBMIT' ? 'SUBMIT' : body.mode === undefined || body.mode === 'REHEARSAL' ? 'REHEARSAL' : body.mode as never, submitConsent: body.submitConsent });
      if (result.created && enableInlineTestWorker) setImmediate(runPrefillWorker);
      return send(response, result.created ? 202 : 200, { data: result.record });
    } catch (error) {
      if (!(error instanceof PrefillError)) throw error;
      const statusCode = error.code === 'VALIDATION' ? 400 : error.code === 'NOT_FOUND' ? 404 : error.code === 'PREFILL_DISABLED' ? 403 : 409;
      return send(response, statusCode, { error: { code: error.code, message: error.message } });
    }
  }

  return NEXT;
}
