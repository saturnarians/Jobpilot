/** Routes: applications. Each function returns NEXT when the request is not one of its routes. */
import { isApplicationStatus } from '../../../../packages/contracts/src/application.ts';
import { service } from '../composition.ts';
import { send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function applicationRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (url.pathname === '/api/v1/applications' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
    return send(response, 200, { data: await service.listForUser(userId, tenantId) });
  }

  if (url.pathname === '/api/v1/applications' && method === 'POST') {
    const body = await readJson(request);
    const idempotencyHeader = request.headers['idempotency-key'];
    const application = await service.create({ userId, jobTitle: body.jobTitle as string, companyName: body.companyName as string }, typeof idempotencyHeader === 'string' ? idempotencyHeader : undefined, tenantId);
    return send(response, 201, { data: application });
  }

  const statusMatch = url.pathname.match(/^\/api\/v1\/applications\/([^/]+)\/status$/);
  if (statusMatch && method === 'PATCH') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
    const body = await readJson(request);
    if (!isApplicationStatus(body.status)) return send(response, 400, { error: { code: 'VALIDATION', message: 'status is not recognized.' } });
    return send(response, 200, { data: await service.transition(decodeURIComponent(statusMatch[1]), userId, body.status, tenantId) });
  }

  // "I applied": the person's own record, so it overrides the workflow (ApplicationService.recordOutcome).
  const appliedMatch = url.pathname.match(/^\/api\/v1\/applications\/([^/]+)\/applied$/);
  if (appliedMatch && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
    const { application } = await service.recordOutcome(userId, tenantId, { applicationId: decodeURIComponent(appliedMatch[1]) }, 'SUBMITTED');
    return send(response, 200, { data: application });
  }

  const match = url.pathname.match(/^\/api\/v1\/applications\/([^/]+)$/);
  if (match && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
    return send(response, 200, { data: await service.getForUser(decodeURIComponent(match[1]), userId, tenantId) });
  }

  return NEXT;
}
