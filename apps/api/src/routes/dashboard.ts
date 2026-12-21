/** Routes: dashboard. Each function returns NEXT when the request is not one of its routes. */
import { buildDashboard } from '../application/dashboard.ts';
import { auth } from '../composition.ts';
import { rememberedSession, send, setSessionCookie } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function dashboardRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, session, sessionToken, userId, tenantId, role } = ctx;
  if (method !== 'GET' || url.pathname !== '/api/v1/dashboard') return NEXT;
  // Web sessions only: the extension's narrow token scopes do not include the dashboard.
  if (!session || !tenantId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to see your dashboard.' } });
  const expiresAt = sessionToken ? await auth.extendSession(sessionToken) : null;
  if (sessionToken && expiresAt) setSessionCookie(response, sessionToken, expiresAt, rememberedSession(request));
  return send(response, 200, { data: await buildDashboard(userId, tenantId, role) });
}
