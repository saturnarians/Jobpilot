/**
 * Routes: the user's own AI key (docs/features/own-ai-key.md). Web session only: extension and personal access tokens
 * cannot reach these routes (their allowlists in server.ts and http/api-token-scopes.ts do not include them), and
 * support access refuses them (http/support-mode.ts). The key is accepted here and never sent back.
 */
import { ownAiKeys } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { OwnAiError, type OwnAiErrorCode } from '../../../../packages/own-ai/src/own-ai-service.ts';

const STATUS: Record<OwnAiErrorCode, number> = {
  DISABLED: 409, VALIDATION: 400, KEY_REJECTED: 422, MODEL_UNSUPPORTED: 422, PROVIDER_UNREACHABLE: 502, NOT_FOUND: 404,
};

export async function ownAiRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId, session } = ctx;
  if (url.pathname !== '/api/v1/own-ai' || !['GET', 'PUT', 'DELETE'].includes(method)) return NEXT;
  if (!session || !tenantId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to the web app to manage your AI key.' } });
  response.setHeader('cache-control', 'private, no-store');
  try {
    if (method === 'GET') return send(response, 200, { data: await ownAiKeys.view(userId) });
    if (method === 'PUT') {
      // Each save makes one real call on the user's key; the limit also slows down key guessing through this route.
      if (!await rateLimit(response, `own-ai-save:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
      return send(response, 200, { data: await ownAiKeys.save(userId, tenantId, await readJson(request)) });
    }
    await ownAiKeys.remove(userId, tenantId);
    return send(response, 200, { data: await ownAiKeys.view(userId) });
  } catch (error) {
    if (error instanceof OwnAiError) return send(response, STATUS[error.code], { error: { code: error.code, message: error.message } });
    throw error;
  }
}
