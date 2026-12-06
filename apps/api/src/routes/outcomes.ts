/** Routes: outcomes. Each function returns NEXT when the request is not one of its routes. */
import { OutcomeService } from '../../../../packages/outcomes/src/outcome-service.ts';
import { isApplicationOutcomeType } from '../../../../packages/contracts/src/outcomes.ts';
import { outcomeService } from '../composition.ts';
import { send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function outcomeRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // Outcome-event routes manage user review/corrections only. Provider ingestion
  // must call OutcomeService from a trusted server-side adapter, never a browser.
  if (url.pathname === '/api/v1/outcomes' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome events require an authenticated account.' } });
    return send(response, 200, { data: await outcomeService.listForUser(userId, tenantId) });
  }

  const outcomeMatch = url.pathname.match(/^\/api\/v1\/outcomes\/([^/]+)$/);
  if (outcomeMatch && method === 'PATCH') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome corrections require an authenticated account.' } });
    const body = await readJson(request);
    if (!isApplicationOutcomeType(body.outcomeType) || body.outcomeType === 'AMBIGUOUS') {
      return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose a specific, supported outcome type.' } });
    }
    if (body.applicationId !== undefined && typeof body.applicationId !== 'string') {
      return send(response, 400, { error: { code: 'VALIDATION', message: 'applicationId must be a string when supplied.' } });
    }
    const event = await outcomeService.correct(decodeURIComponent(outcomeMatch[1]), userId, tenantId, {
      outcomeType: body.outcomeType,
      ...(typeof body.applicationId === 'string' ? { applicationId: body.applicationId } : {}),
      reason: typeof body.reason === 'string' ? body.reason : '',
    });
    return send(response, 200, { data: event });
  }

  const outcomeDismissMatch = url.pathname.match(/^\/api\/v1\/outcomes\/([^/]+)\/dismiss$/);
  if (outcomeDismissMatch && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome updates require an authenticated account.' } });
    const body = await readJson(request);
    await outcomeService.dismiss(decodeURIComponent(outcomeDismissMatch[1]), userId, tenantId, typeof body.reason === 'string' ? body.reason : '');
    return send(response, 200, { data: { dismissed: true } });
  }

  if (outcomeMatch && method === 'DELETE') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome deletion requires an authenticated account.' } });
    const body = await readJson(request);
    await outcomeService.delete(decodeURIComponent(outcomeMatch[1]), userId, tenantId, typeof body.reason === 'string' ? body.reason : '');
    return send(response, 200, { data: { deleted: true } });
  }

  return NEXT;
}
