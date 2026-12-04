/** Routes: autopilot. Each function returns NEXT when the request is not one of its routes. */
import { AnswerError } from '../../../../packages/application-answers/src/answers-service.ts';
import { autopilotFlagsFromEnv } from '../../../../packages/browser-prefill/src/autopilot.ts';
import { executionSettings, secretBox, applicationAnswers } from '../composition.ts';
import { send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function autopilotRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, session, userId, tenantId } = ctx;
  // What autopilot can do for this user on this server (for the session page).
  if (url.pathname === '/api/v1/autopilot' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    const flags = autopilotFlagsFromEnv();
    const mode = (await executionSettings.getPreference(userId, tenantId)).mode;
    return send(response, 200, { data: { submitAvailable: flags.submit && flags.submitAdapters.size > 0, submitAdapters: [...flags.submitAdapters],
      executionMode: mode, submitAllowedForYou: flags.submit && mode === 'AUTONOMOUS', reuseAnswers: flags.reuseAnswers,
      sensitiveDefaults: flags.sensitiveDefaults, encryptionConfigured: secretBox !== null } });
  }

  // Saved application answers (autopilot). Stored only when the user types them; used only when the flags allow.
  const answersRoute = url.pathname.match(/^\/api\/v1\/application-answers(?:\/([0-9a-f-]{36}))?$/i);
  if (answersRoute) {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saved answers require an authenticated tenant session.' } });
    try {
      if (method === 'GET' && !answersRoute[1]) return send(response, 200, { data: await applicationAnswers.list(userId, tenantId) });
      if (method === 'PUT' && !answersRoute[1]) return send(response, 200, { data: await applicationAnswers.save(userId, tenantId, await readJson(request)) });
      if (method === 'DELETE' && answersRoute[1]) { await applicationAnswers.delete(userId, tenantId, answersRoute[1]); return send(response, 200, { data: { deleted: true } }); }
    } catch (error) {
      if (error instanceof AnswerError) return send(response, error.code === 'NOT_FOUND' ? 404 : 400, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }

  return NEXT;
}
