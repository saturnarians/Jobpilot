/** Routes: autopilot. Each function returns NEXT when the request is not one of its routes. */
import { AnswerError } from '../../../../packages/application-answers/src/answers-service.ts';
import { autopilotFlagsFromEnv } from '../../../../packages/browser-prefill/src/autopilot.ts';
import { SENSITIVE_QUESTION } from '../../../../packages/matching/src/matching.ts';
import { categorizeQuestion } from '../../../../packages/application-answers/src/answers.ts';
import { executionSettings, secretBox, applicationAnswers, userAdmin } from '../composition.ts';
import { send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function autopilotRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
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
    const { support } = ctx;
    const hideSensitive = support !== null && support.actorRole !== 'SUPERADMIN';
    // A free-text question can be sensitive too ("What is your expected salary?"), so the category column is not enough.
    const isSensitive = (answer: { category?: unknown; question?: unknown }) => Boolean(answer.category) || (typeof answer.question === 'string' && (categorizeQuestion(answer.question) !== null || SENSITIVE_QUESTION.test(answer.question)));
    const refuse = () => send(response, 403, { error: { code: 'SUPPORT_NOT_ALLOWED', message: 'Sensitive answers can only be changed by the account owner or a superadmin.' } });
    try {
      if (method === 'GET' && !answersRoute[1]) {
        const answers = await applicationAnswers.list(userId, tenantId);
        if (support && !hideSensitive && answers.some(isSensitive)) await userAdmin.record(support.actorUserId, 'support.sensitive.read', userId, { access: support.id });
        return send(response, 200, { data: hideSensitive ? answers.map((answer) => isSensitive(answer) ? { ...answer, answer: null, hidden: true } : answer) : answers });
      }
      if (hideSensitive && method === 'DELETE' && (await applicationAnswers.list(userId, tenantId)).some((answer) => answer.id === answersRoute[1] && isSensitive(answer))) return refuse();
      if (method === 'PUT' && !answersRoute[1]) {
        const body = await readJson(request);
        if (hideSensitive && isSensitive(body)) return refuse();
        return send(response, 200, { data: await applicationAnswers.save(userId, tenantId, body) });
      }
      if (method === 'DELETE' && answersRoute[1]) { await applicationAnswers.delete(userId, tenantId, answersRoute[1]); return send(response, 200, { data: { deleted: true } }); }
    } catch (error) {
      if (error instanceof AnswerError) return send(response, error.code === 'NOT_FOUND' ? 404 : 400, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }

  return NEXT;
}
