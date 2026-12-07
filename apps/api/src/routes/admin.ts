/** Routes: admin. Each function returns NEXT when the request is not one of its routes. */
import { fillAccuracy, persistence, userAdmin } from '../composition.ts';
import { boundedInteger, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { requireAdmin } from './guards.ts';

export async function adminRoutes(ctx: AuthedContext): Promise<unknown> {
  const { response, url, method } = ctx;
  if (!url.pathname.startsWith('/api/v1/admin/')) return NEXT;

  if (url.pathname === '/api/v1/admin/job-sources/health' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await persistence.listJobSources() });
  }

  // Totals across users by portal and site; no user ids or field values (docs/features/fill-accuracy.md).
  if (url.pathname === '/api/v1/admin/accuracy' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await fillAccuracy.forOperators(boundedInteger(url.searchParams.get('days'), 30, 1, 365)) });
  }

  if (url.pathname === '/api/v1/admin/audit-log' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await userAdmin.auditLog(boundedInteger(url.searchParams.get('limit'), 50, 1, 500)) });
  }

  return NEXT;
}
