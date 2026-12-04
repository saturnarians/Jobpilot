/** Routes: admin. Each function returns NEXT when the request is not one of its routes. */
import { persistence, userAdmin } from '../composition.ts';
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

  if (url.pathname === '/api/v1/admin/audit-log' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await userAdmin.auditLog(boundedInteger(url.searchParams.get('limit'), 50, 1, 500)) });
  }

  return NEXT;
}
