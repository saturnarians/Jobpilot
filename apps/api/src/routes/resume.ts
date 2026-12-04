/** Routes: resume. Each function returns NEXT when the request is not one of its routes. */
import { ResumeConflictError } from '../../../../packages/resume/src/resume-service.ts';
import { ResumeValidationError } from '../../../../packages/resume/src/resume.ts';
import { store, resumes } from '../composition.ts';
import { rateLimit, send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function resumeRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // Structured resume (JSON Resume). PUT requires the version being replaced, so devices cannot overwrite each other.
  if (url.pathname === '/api/v1/resume' || url.pathname === '/api/v1/resume/export') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    if (method === 'GET' && url.pathname === '/api/v1/resume/export') {
      const stored = await resumes.get(userId, tenantId);
      if (!stored) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'No resume saved yet.' } });
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="resume.json"', 'cache-control': 'private, no-store' });
      return response.end(JSON.stringify({ $schema: 'https://raw.githubusercontent.com/jsonresume/resume-schema/v1.0.0/schema.json', ...stored.resume }, null, 2));
    }
    if (method === 'GET') return send(response, 200, { data: await resumes.get(userId, tenantId) });
    if (method === 'DELETE') return send(response, 200, { data: { deleted: await resumes.delete(userId, tenantId) } });
    if (method === 'PUT') {
      if (!await rateLimit(response, `resume:${tenantId}:${userId}`, 60, 60 * 60_000)) return;
      const body = await readJson(request, 220_000);
      const expectedVersion = Number.isInteger(body.expectedVersion) ? Number(body.expectedVersion) : undefined;
      try {
        return send(response, 200, { data: await resumes.put(userId, tenantId, body.resume, expectedVersion) });
      } catch (error) {
        if (error instanceof ResumeValidationError) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
        if (error instanceof ResumeConflictError) return send(response, 409, { error: { code: 'CONFLICT', message: error.message, currentVersion: error.currentVersion } });
        throw error;
      }
    }
  }

  return NEXT;
}
