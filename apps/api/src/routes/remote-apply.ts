/**
 * Routes: remote apply (docs/features/remote-apply.md). The Telegram webhook, Telegram linking, personal access tokens,
 * and the request API that MCP clients use. Each function returns NEXT when the request is not one of its routes.
 */
import { apiTokens, store, remoteApply, telegram, telegramLinks } from '../composition.ts';
import { RemoteApplyError } from '../../../../packages/remote-apply/src/remote-apply-service.ts';
import { ApiTokenError } from '../../../../packages/identity/src/api-token-service.ts';
import { TelegramLinkError } from '../../../../packages/telegram/src/telegram-link-service.ts';
import { rateLimit, readJson, readRaw, safeTokenEqual, send } from '../http/http.ts';
import { recordAgentRun } from '../../../../packages/agents/src/agent-service.ts';
import { NEXT, type AuthedContext, type PublicContext } from './context.ts';

/**
 * POST /api/v1/telegram/webhook. No session: Telegram proves itself with the secret token set by
 * `pnpm telegram:webhook`. The update is only stored; the worker handles it, so this answers within milliseconds and a
 * Telegram retry of the same update is stored once.
 */
export async function telegramWebhookRoute(ctx: PublicContext): Promise<unknown> {
  const { request, response, url, method } = ctx;
  if (url.pathname !== '/api/v1/telegram/webhook') return NEXT;
  if (method !== 'POST' || !telegram || telegram.config.mode !== 'webhook' || !telegram.config.webhookSecret) {
    return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  }
  const secret = request.headers['x-telegram-bot-api-secret-token'];
  if (typeof secret !== 'string' || !safeTokenEqual(telegram.config.webhookSecret, secret)) {
    return send(response, 401, { error: { code: 'INVALID_SECRET', message: 'Invalid webhook secret.' } });
  }
  let update: unknown;
  try { update = JSON.parse((await readRaw(request, 256_000)).toString('utf8')); }
  catch { return send(response, 400, { error: { code: 'VALIDATION', message: 'Invalid JSON.' } }); }
  // Unknown shapes are acknowledged too: a non-200 would only make Telegram retry the same payload.
  await telegram.inbox.store(update);
  return send(response, 200, { ok: true });
}

export async function remoteApplyRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId, apiTokenPrincipal, usingExtensionToken } = ctx;
  const path = url.pathname;
  const isTelegram = path === '/api/v1/telegram' || path.startsWith('/api/v1/telegram/');
  const isTokens = path === '/api/v1/api-tokens' || path.startsWith('/api/v1/api-tokens/');
  const isRequests = path === '/api/v1/remote-apply/requests' || path.startsWith('/api/v1/remote-apply/requests/');
  if (!isTelegram && !isTokens && !isRequests) return NEXT;
  if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });

  // Settings that create or remove credentials need the user's own signed-in browser, never a token.
  if ((isTelegram || isTokens) && (apiTokenPrincipal || usingExtensionToken || !ctx.session)) {
    return send(response, 403, { error: { code: 'SESSION_REQUIRED', message: 'Manage this from your JobPilot account page.' } });
  }

  try {
    if (isTelegram) {
      if (method === 'GET' && path === '/api/v1/telegram') {
        const link = await telegramLinks.forUser(userId, tenantId);
        return send(response, 200, { data: { available: Boolean(telegram), botUsername: telegram?.config.botUsername ?? null,
          linked: Boolean(link), linkedAt: link?.linkedAt ?? null, sendScreenshots: link?.sendScreenshots ?? null } });
      }
      if (method === 'POST' && path === '/api/v1/telegram/link-code') {
        if (!telegram) return send(response, 503, { error: { code: 'NOT_CONFIGURED', message: 'The Telegram bot is not set up on this server.' } });
        if (!await rateLimit(response, `telegram-link-code:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
        const { code, expiresAt } = await telegramLinks.createCode(userId, tenantId);
        const username = telegram.config.botUsername;
        return send(response, 201, { data: { code, expiresAt, deepLink: username ? `https://t.me/${username}?start=${code}` : null } });
      }
      if (method === 'DELETE' && path === '/api/v1/telegram/link') {
        await telegramLinks.unlinkUser(userId, tenantId);
        return send(response, 200, { data: { linked: false } });
      }
      return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
    }

    if (isTokens) {
      if (method === 'GET' && path === '/api/v1/api-tokens') return send(response, 200, { data: await apiTokens.list(userId, tenantId) });
      if (method === 'POST' && path === '/api/v1/api-tokens') {
        if (!await rateLimit(response, `api-token-create:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
        const body = await readJson(request);
        const created = await apiTokens.create(userId, tenantId, { name: body.name, scopes: body.scopes, expiresInDays: body.expiresInDays });
        // The token is returned once and never again.
        response.setHeader('cache-control', 'no-store');
        return send(response, 201, { data: { token: created.token, ...created.summary } });
      }
      const revoke = path.match(/^\/api\/v1\/api-tokens\/([0-9a-f-]{36})$/i);
      if (method === 'DELETE' && revoke) { await apiTokens.revoke(userId, tenantId, revoke[1]!); return send(response, 200, { data: { revoked: true } }); }
      return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
    }

    // Request API (MCP clients with a token, or the signed-in user).
    if (path === '/api/v1/remote-apply/requests') {
      if (method === 'GET') return send(response, 200, { data: await remoteApply.list(userId, tenantId, Number(url.searchParams.get('limit') ?? 10), url.searchParams.get('sessionId')) });
      if (method === 'POST') {
        const body = await readJson(request);
        const { request: created, created: isNew } = await remoteApply.create(userId, tenantId, { channel: 'mcp', url: body.url });
        if (isNew && apiTokenPrincipal) await recordAgentRun(store, 'assistant', userId, 'Sent a job link to fill');
        return send(response, isNew ? 202 : 200, { data: created });
      }
    }
    const one = path.match(/^\/api\/v1\/remote-apply\/requests\/([0-9a-f-]{36})(?:\/(screenshot|approve|skip))?$/i);
    if (one) {
      const [, id, action] = one as unknown as [string, string, string | undefined];
      if (method === 'GET' && !action) {
        const view = await remoteApply.view(userId, tenantId, id);
        return view ? send(response, 200, { data: view }) : send(response, 404, { error: { code: 'NOT_FOUND', message: 'Application not found.' } });
      }
      if (method === 'GET' && action === 'screenshot') {
        const image = await remoteApply.screenshot(userId, tenantId, id);
        if (!image) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Screenshot not found.' } });
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return response.end(image);
      }
      if (method === 'POST' && action === 'approve') {
        if (!ctx.session || ctx.support) return send(response, 403, { error: { code: 'SESSION_REQUIRED', message: 'Only you can approve: open this application in JobPilot or Telegram.' } });
        if (!await rateLimit(response, `remote-approve:${tenantId}:${userId}`, 20, 60 * 60_000)) return;
        return send(response, 202, { data: await remoteApply.approve(userId, tenantId, id) });
      }
      if (method === 'POST' && action === 'skip') return send(response, 200, { data: await remoteApply.skip(userId, tenantId, id) });
    }
    return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  } catch (error) {
    if (error instanceof RemoteApplyError) {
      const status = { VALIDATION: 400, NOT_FOUND: 404, CONFLICT: 409, RATE_LIMITED: 429, DISABLED: 403 }[error.code];
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof ApiTokenError) return send(response, error.code === 'NOT_FOUND' ? 404 : error.code === 'LIMIT' ? 409 : 400, { error: { code: error.code, message: error.message } });
    if (error instanceof TelegramLinkError) return send(response, 429, { error: { code: error.code, message: error.message } });
    throw error;
  }
}
