/**
 * Routes: search chat (docs/features/search-chat.md). Returns NEXT for other paths.
 * Chats, messages and memory are owner-only; a saved search is created only by POST …/save.
 */
import { SearchChatError } from '../../../../packages/search-chat/src/search-chat-service.ts';
import { ScoringError } from '../../../../packages/scoring/src/scoring-service.ts';
import { searchChat } from '../composition.ts';
import { rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

const CHAT = /^\/api\/v1\/search-chats(?:\/([0-9a-f-]{36})(?:\/(messages|proposal|save))?)?$/i;
const MEMORY = /^\/api\/v1\/search-memory(?:\/([0-9a-f-]{36}))?$/i;

export async function searchChatRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const chat = url.pathname.match(CHAT);
  const memory = url.pathname.match(MEMORY);
  if (!chat && !memory) return NEXT;
  if (!tenantId || ctx.usingExtensionToken) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to use the search chat.' } });
  try {
    if (memory) {
      const [, memoryId] = memory;
      if (!memoryId && method === 'GET') return send(response, 200, { data: await searchChat.memory(userId, tenantId) });
      if (!memoryId && method === 'POST') return send(response, 201, { data: await searchChat.remember(userId, tenantId, await readJson(request)) });
      if (!memoryId && method === 'DELETE') { await searchChat.forgetAll(userId, tenantId); return send(response, 200, { data: { deleted: true } }); }
      if (memoryId && method === 'DELETE') { await searchChat.forget(userId, tenantId, memoryId); return send(response, 200, { data: { deleted: true } }); }
    } else if (chat) {
      const [, chatId, part] = chat;
      if (!chatId && method === 'GET') return send(response, 200, { data: await searchChat.chats(userId, tenantId) });
      if (!chatId && method === 'POST') {
        if (!await rateLimit(response, `search-chat-start:${tenantId}:${userId}`, 20, 60 * 60_000)) return;
        return send(response, 201, { data: await searchChat.start(userId, tenantId) });
      }
      if (chatId && !part && method === 'GET') return send(response, 200, { data: await searchChat.messages(userId, tenantId, chatId) });
      if (chatId && !part && method === 'DELETE') { await searchChat.remove(userId, tenantId, chatId); return send(response, 200, { data: { deleted: true } }); }
      if (part === 'messages' && method === 'POST') {
        // Each turn may call the model; the global daily budget applies on top of this.
        if (!await rateLimit(response, `search-chat-turn:${tenantId}:${userId}`, 30, 60 * 60_000)) return;
        const body = await readJson(request);
        return send(response, 200, { data: await searchChat.send(userId, tenantId, chatId, body.message) });
      }
      if (part === 'proposal' && method === 'PUT') return send(response, 200, { data: await searchChat.updateProposal(userId, tenantId, chatId, await readJson(request)) });
      if (part === 'save' && method === 'POST') {
        const body = await readJson(request);
        return send(response, 201, { data: await searchChat.save(userId, tenantId, chatId, body.name) });
      }
    }
  } catch (error) {
    if (!(error instanceof SearchChatError) && !(error instanceof ScoringError)) throw error;
    const status = ({ NOT_FOUND: 404, VALIDATION: 400, LIMIT: 409 } as Record<string, number>)[error.code] ?? 400;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  return send(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' } });
}
