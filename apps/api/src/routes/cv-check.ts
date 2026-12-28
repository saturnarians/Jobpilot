/** Routes: CV check (docs/features/cv-check.md). Only autofix/apply changes the resume, with text the user accepted. */
import { CvCheckError } from '../../../../packages/ats-cv-check/src/cv-check-service.ts';
import { AutoFixError } from '../../../../packages/ats-cv-check/src/autofix-service.ts';
import { cvAutoFix, cvCheck } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

const STATUS: Record<CvCheckError['code'] | AutoFixError['code'], number> = { NO_RESUME: 409, NOT_FOUND: 404, UNREADABLE: 422, NOT_FIXABLE: 400, VALIDATION: 400, CONFLICT: 409 };
const ID = /^[A-Za-z0-9_-]{1,100}$/;

export async function cvCheckRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (!url.pathname.startsWith('/api/v1/cv-check')) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
  try {
    // The general score: Impact, Brevity, Style, Sections and Soft skills, with a fix for each issue.
    if (url.pathname === '/api/v1/cv-check' && method === 'GET') return send(response, 200, { data: await cvCheck.check(userId, tenantId) });
    // The match with one job: GET /api/v1/cv-check/job?jobId=… or ?sessionId=…
    if (url.pathname === '/api/v1/cv-check/job' && method === 'GET') {
      const jobId = url.searchParams.get('jobId') ?? undefined, sessionId = url.searchParams.get('sessionId') ?? undefined;
      if ((!jobId && !sessionId) || (jobId && !ID.test(jobId)) || (sessionId && !ID.test(sessionId))) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Send a jobId or a sessionId.' } });
      }
      return send(response, 200, { data: await cvCheck.forJob(userId, tenantId, { jobId, sessionId }) });
    }
    // What a parser reads from the generated CV, or from an uploaded file ({ cvId }). Each read is a Python process.
    if (url.pathname === '/api/v1/cv-check/ats' && method === 'POST') {
      if (!await rateLimit(response, `cv-check-ats:${tenantId}:${userId}`, 20, 60 * 60_000)) return;
      const body = await readJson(request, 2_000);
      const cvId = typeof body.cvId === 'string' && ID.test(body.cvId) ? body.cvId : undefined;
      if (body.cvId !== undefined && !cvId) return send(response, 400, { error: { code: 'VALIDATION', message: 'That CV id is not valid.' } });
      return send(response, 200, { data: await cvCheck.ats(userId, tenantId, cvId) });
    }
    // AutoFix: propose a rewrite of one point or the summary (may use the AI), then save it only when accepted.
    if (url.pathname === '/api/v1/cv-check/autofix' && method === 'POST') {
      if (!await rateLimit(response, `cv-autofix:${tenantId}:${userId}`, 60, 60 * 60_000)) return;
      return send(response, 200, { data: await cvAutoFix.propose(userId, tenantId, await readJson(request, 4_000)) });
    }
    if (url.pathname === '/api/v1/cv-check/autofix/apply' && method === 'POST') {
      return send(response, 200, { data: await cvAutoFix.apply(userId, tenantId, await readJson(request, 24_000)) });
    }
  } catch (error) {
    if (error instanceof CvCheckError || error instanceof AutoFixError) return send(response, STATUS[error.code], { error: { code: error.code, message: error.message } });
    throw error;
  }
  return NEXT;
}
