/** Routes: dashboard. Each function returns NEXT when the request is not one of its routes. */
import { buildDashboard } from '../application/dashboard.ts';
import { send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function dashboardRoutes(ctx: AuthedContext): Promise<unknown> {
  const { response, url, method, session, userId, tenantId, role } = ctx;
  if (method !== 'GET' || url.pathname !== '/api/v1/dashboard') return NEXT;
  // Web sessions only: the extension's narrow token scopes do not include the dashboard.
  if (!session || !tenantId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to see your dashboard.' } });
  return send(response, 200, { data: await buildDashboard(userId, tenantId, role) });
}
