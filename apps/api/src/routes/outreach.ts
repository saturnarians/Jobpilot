/**
 * Routes: warm intro for one application (docs/features/warm-intro.md). Returns NEXT for other paths.
 * Nothing is ever sent: the draft is copied or opened in the user's own email app.
 */
import { OutreachError } from '../../../../packages/outreach/src/outreach-service.ts';
import { outreach } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

const BASE = /^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/outreach(?:\/(contacts|draft))?(?:\/([0-9a-f-]{36}))?$/i;

export async function outreachRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const match = url.pathname.match(BASE);
  if (!match) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to use warm intros.' } });
  const [, sessionId, part, contactId] = match;
  try {
    if (!part && method === 'GET') {
      const [contacts, draft] = await Promise.all([outreach.contacts(userId, tenantId, sessionId), outreach.draft(userId, tenantId, sessionId)]);
      return send(response, 200, { data: { contacts, draft, searchAvailable: outreach.searchAvailable } });
    }
    if (part === 'contacts' && !contactId && method === 'POST') {
      const body = await readJson(request);
      const from = String(body.from ?? '');
      if (from === 'search') {
        // Web searches cost money on hosted providers; keep them modest per user.
        if (!await rateLimit(response, `outreach-search:${tenantId}:${userId}`, 10, 24 * 60 * 60_000)) return;
        return send(response, 200, { data: { added: await outreach.fromSearch(userId, tenantId, sessionId) } });
      }
      if (!await rateLimit(response, `outreach-find:${tenantId}:${userId}`, 30, 60 * 60_000)) return;
      if (from === 'posting') return send(response, 200, { data: { added: await outreach.fromPosting(userId, tenantId, sessionId) } });
      if (from === 'page') return send(response, 200, { data: { added: await outreach.fromPage(userId, tenantId, sessionId, body) } });
      if (from === 'manual') return send(response, 201, { data: { added: await outreach.addManual(userId, tenantId, sessionId, body) } });
      return send(response, 400, { error: { code: 'VALIDATION', message: 'from must be posting, page, search or manual.' } });
    }
    if (part === 'contacts' && contactId && method === 'DELETE') {
      await outreach.removeContact(userId, tenantId, sessionId, contactId);
      return send(response, 200, { data: { deleted: true } });
    }
    if (part === 'draft' && method === 'POST') {
      if (!await rateLimit(response, `outreach-draft:${tenantId}:${userId}`, 20, 60 * 60_000)) return;
      const body = await readJson(request);
      const chosen = body.contactId === undefined || body.contactId === null ? null : String(body.contactId);
      return send(response, 200, { data: await outreach.writeDraft(userId, tenantId, sessionId, chosen) });
    }
    if (part === 'draft' && method === 'PUT') {
      const body = await readJson(request);
      return send(response, 200, { data: await outreach.saveDraft(userId, tenantId, sessionId, body.body) });
    }
  } catch (error) {
    if (!(error instanceof OutreachError)) throw error;
    const status = { NOT_FOUND: 404, VALIDATION: 400, UNAVAILABLE: 503, BLOCKED: 422 }[error.code];
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  return send(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' } });
}
