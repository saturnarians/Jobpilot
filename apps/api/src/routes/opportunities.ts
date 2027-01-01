/**
 * Routes: opportunities (docs/features/opportunities.md). Scholarships, grants and fellowships to find and track.
 * There is deliberately no route that drafts, fills or submits anything for them.
 */
import { OpportunityError } from '../../../../packages/opportunities/src/opportunity-service.ts';
import { KINDS, type Kind } from '../../../../packages/opportunities/src/page-reader.ts';
import { opportunities } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

const STATUS: Record<OpportunityError['code'], number> = { VALIDATION: 400, NOT_FOUND: 404, CONFLICT: 409, UNREADABLE: 422, FORBIDDEN: 403 };
const ITEM = /^\/api\/v1\/opportunities\/(opp_[A-Za-z0-9-]{1,60})(\/save)?$/;

export async function opportunityRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (!url.pathname.startsWith('/api/v1/opportunities')) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
  // An admin working in someone's account acts as that user: sharing with everyone stays with their own account.
  const isAdmin = ctx.role !== 'USER' && !ctx.support;
  try {
    if (url.pathname === '/api/v1/opportunities' && method === 'GET') {
      const kinds = (url.searchParams.get('kinds') ?? '').split(',').filter((kind): kind is Kind => (KINDS as readonly string[]).includes(kind));
      const within = Number(url.searchParams.get('within') ?? '');
      return send(response, 200, { data: await opportunities.list(userId, tenantId, {
        kinds, noFeeOnly: url.searchParams.get('noFee') === '1', savedOnly: url.searchParams.get('saved') === '1',
        ...(Number.isInteger(within) && within >= 1 && within <= 365 ? { closingWithinDays: within } : {}),
        q: (url.searchParams.get('q') ?? '').slice(0, 100),
      }), canShare: isAdmin });
    }
    if (url.pathname === '/api/v1/opportunities/closing-soon' && method === 'GET') {
      return send(response, 200, { data: await opportunities.closingSoon(userId, tenantId) });
    }
    if (url.pathname === '/api/v1/opportunities/preferences') {
      if (method === 'GET') return send(response, 200, { data: await opportunities.preferences(userId, tenantId) });
      if (method === 'PUT') return send(response, 200, { data: await opportunities.setPreferences(userId, tenantId, await readJson(request, 2_000)) });
    }
    // Reads an official page into a draft the user checks; nothing is saved. Each read fetches a page.
    if (url.pathname === '/api/v1/opportunities/read' && method === 'POST') {
      if (!await rateLimit(response, `opportunity-read:${tenantId}:${userId}`, 30, 60 * 60_000)) return;
      return send(response, 200, { data: await opportunities.read((await readJson(request, 4_000)).url) });
    }
    if (url.pathname === '/api/v1/opportunities' && method === 'POST') {
      if (!await rateLimit(response, `opportunity-add:${tenantId}:${userId}`, 60, 24 * 60 * 60_000)) return;
      return send(response, 201, { data: await opportunities.create(userId, tenantId, isAdmin, await readJson(request, 16_000)) });
    }
    const item = url.pathname.match(ITEM);
    if (item) {
      const [, id, save] = item;
      if (save && (method === 'PUT' || method === 'DELETE')) {
        await opportunities.setSaved(userId, tenantId, id!, method === 'PUT');
        return send(response, 200, { data: { saved: method === 'PUT' } });
      }
      if (!save && method === 'GET') {
        const listing = await opportunities.get(userId, tenantId, id!);
        return listing ? send(response, 200, { data: listing }) : send(response, 404, { error: { code: 'NOT_FOUND', message: 'That opportunity is not listed, or it has closed.' } });
      }
      if (!save && method === 'DELETE') {
        await opportunities.remove(userId, tenantId, isAdmin, id!);
        return send(response, 200, { data: { removed: true } });
      }
    }
  } catch (error) {
    if (error instanceof OpportunityError) return send(response, STATUS[error.code], { error: { code: error.code, message: error.message } });
    throw error;
  }
  return NEXT;
}
