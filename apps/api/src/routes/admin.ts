/** Routes: admin. Each function returns NEXT when the request is not one of its routes. */
import { persistence } from '../composition.ts';
import { safeTokenEqual, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function adminRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method } = ctx;
  if (url.pathname === '/api/v1/admin/job-sources/health' && method === 'GET') {
    const configuredToken = process.env.JOBPILOT_ADMIN_TOKEN ?? '';
    const providedToken = typeof request.headers['x-admin-token'] === 'string' ? request.headers['x-admin-token'] : '';
    if (!configuredToken || !providedToken || !safeTokenEqual(configuredToken, providedToken)) return send(response, 403, { error: { code: 'ADMIN_REQUIRED', message: 'Admin access is not configured or authorized.' } });
    const rows = await persistence.listJobSources();
    return send(response, 200, { data: rows });
  }


  return NEXT;
}
