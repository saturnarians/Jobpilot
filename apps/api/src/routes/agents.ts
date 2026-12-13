/** Routes: the user's own agents (docs/features/agents.md). Admin controls are in admin.ts. */
import { agents } from '../composition.ts';
import { readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function agentRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, session } = ctx;
  const match = url.pathname.match(/^\/api\/v1\/agents(?:\/([a-z]{1,20}))?$/);
  if (!match || !(match[1] ? method === 'PUT' : method === 'GET')) return NEXT;
  if (!session) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to manage your agents.' } });
  if (match[1]) await agents.setForUser(userId, match[1], (await readJson(request)).enabled);
  return send(response, 200, { data: await agents.forUser(userId) });
}
