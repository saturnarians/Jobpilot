/** Routes: execution. Each function returns NEXT when the request is not one of its routes. */
import { executionSettings, store } from '../composition.ts';
import { digestEnabled, setDigestEnabled } from '../../../../packages/email/src/daily-digest.ts';
import { rateLimit, send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function executionRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // The daily email about waiting jobs (docs/features/daily-digest.md).
  if (url.pathname === '/api/v1/daily-digest' && (method === 'GET' || method === 'PUT')) {
    if (method === 'GET') return send(response, 200, { data: { enabled: await digestEnabled(store, userId) } });
    if (!await rateLimit(response, `daily-digest:${userId}`, 30, 60_000)) return;
    const body = await readJson(request);
    if (typeof body.enabled !== 'boolean') return send(response, 400, { error: { code: 'VALIDATION', message: 'enabled must be true or false.' } });
    return send(response, 200, { data: { enabled: await setDigestEnabled(store, userId, body.enabled) } });
  }
  if (url.pathname.startsWith('/api/v1/execution-preference') || url.pathname.startsWith('/api/v1/execution-consents')) {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Execution settings require an authenticated account.' } });
    if (!await rateLimit(response, `execution-settings:${tenantId}:${userId}`, 60, 60_000)) return;
    if (url.pathname === '/api/v1/execution-preference' && method === 'GET') {
      return send(response, 200, { data: await executionSettings.getPreference(userId, tenantId) });
    }
    if (url.pathname === '/api/v1/execution-preference' && method === 'PATCH') {
      const body = await readJson(request);
      return send(response, 200, { data: await executionSettings.updatePreference(userId, tenantId, body.mode) });
    }
    if (url.pathname === '/api/v1/execution-consents' && method === 'GET') {
      return send(response, 200, { data: await executionSettings.listConsents(userId, tenantId) });
    }
    if (url.pathname === '/api/v1/execution-consents' && method === 'POST') {
      const body = await readJson(request);
      const consent = await executionSettings.grantConsent(userId, tenantId, { scope: body.scope, target: body.target, expiresAt: body.expiresAt, policyVersion: body.policyVersion });
      return send(response, 201, { data: consent });
    }
    const consentRevokePrefix = '/api/v1/execution-consents/';
    const consentRevokeSuffix = '/revoke';
    if (url.pathname.startsWith(consentRevokePrefix) && url.pathname.endsWith(consentRevokeSuffix) && method === 'POST') {
      const consentId = url.pathname.slice(consentRevokePrefix.length, -consentRevokeSuffix.length);
      if (!consentId || consentId.includes('/')) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Consent not found.' } });
      return send(response, 200, { data: await executionSettings.revokeConsent(userId, tenantId, decodeURIComponent(consentId)) });
    }
  }

  return NEXT;
}
