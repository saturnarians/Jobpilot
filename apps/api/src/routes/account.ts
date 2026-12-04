/** Routes: account. Each function returns NEXT when the request is not one of its routes. */
import { store, auth, accountData } from '../composition.ts';
import { rateLimit, send, clearSessionCookie, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function accountRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, session, userId, tenantId } = ctx;
  // Account data: full export, and permanent deletion after a password check.
  if (url.pathname === '/api/v1/account/export' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    if (!await rateLimit(response, `account-export:${tenantId}:${userId}`, 3, 60 * 60_000)) return;
    const exported = await accountData.export(userId, tenantId);
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="jobpilot-export.json"', 'cache-control': 'private, no-store' });
    return response.end(JSON.stringify(exported, null, 2));
  }
  if (url.pathname === '/api/v1/account/delete' && method === 'POST') {
    if (!tenantId || !session) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to the web app to delete your account.' } });
    if (!await rateLimit(response, `account-delete:${tenantId}:${userId}`, 5, 60 * 60_000)) return;
    const body = await readJson(request);
    if (body.confirm !== 'DELETE MY ACCOUNT') return send(response, 400, { error: { code: 'VALIDATION', message: 'Type DELETE MY ACCOUNT to confirm.' } });
    if (!await auth.confirmPassword(userId, tenantId, body.password)) return send(response, 403, { error: { code: 'AUTH_INVALID', message: 'Password is incorrect.' } });
    await accountData.delete(userId, tenantId);
    clearSessionCookie(response);
    return send(response, 200, { data: { deleted: true } });
  }

  return NEXT;
}
