/** Routes: the user's own decision-model key (docs/features/step-chooser.md). A stored key is never returned. */
import { DecisionKeyError } from '../../../../packages/step-chooser/src/decision-key-service.ts';
import { decisionKeys } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function decisionModelRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId, session } = ctx;
  if (url.pathname !== '/api/v1/decision-model' || !['GET', 'PUT', 'DELETE'].includes(method)) return NEXT;
  if (!session || !tenantId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to manage your decision model.' } });
  if (method === 'PUT') {
    if (!await rateLimit(response, `decision-key:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
    try { await decisionKeys.save(userId, tenantId, await readJson(request)); } catch (error) {
      if (error instanceof DecisionKeyError) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
      throw error;
    }
  }
  if (method === 'DELETE') await decisionKeys.remove(userId, tenantId);
  return send(response, 200, { data: await decisionKeys.status(userId, tenantId) });
}
