/**
 * JobPilot API entry point: request setup, CORS, CSRF, authentication, then route modules in order.
 * Routes live in ./routes, HTTP helpers in ./http, services in ./composition.ts.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { store, auth, extensionAuth, apiTokens, instantApply, runPrefillWorker, port, isProduction, enableInlineTestWorker, host, metrics, errorReporter, activity, supportAccess, userAdmin, agents } from './composition.ts';
import { looksLikeApiToken } from '../../../packages/identity/src/api-token-service.ts';
import { apiTokenAllows } from './http/api-token-scopes.ts';
import { remoteApplyRoutes, telegramWebhookRoute } from './routes/remote-apply.ts';
import { moduleOf } from '../../../packages/observability/src/metrics.ts';
import { readBearerToken, rateLimit, isValidOrigin, setJsonHeaders, send, readCookie, COOKIE_NAME } from './http/http.ts';
import { pageRoutes } from './routes/pages.ts';
import { extensionTokenRoutes } from './routes/extension-auth.ts';
import { billingWebhookRoute, billingRoutes } from './routes/billing.ts';
import { healthRoutes } from './routes/health.ts';
import { dashboardRoutes } from './routes/dashboard.ts';
import { clientIp } from './http/client-ip.ts';
import { googleAuthRoutes } from './routes/google-auth.ts';
import { authRoutes, sessionRoutes } from './routes/auth.ts';
import { instantApplyRoutes, instantApplyHandoffRoutes } from './routes/instant-apply.ts';
import { executionRoutes } from './routes/execution.ts';
import { profileRoutes, profileEvidenceRoutes } from './routes/profile.ts';
import { accountRoutes } from './routes/account.ts';
import { resumeRoutes } from './routes/resume.ts';
import { autopilotRoutes } from './routes/autopilot.ts';
import { prefillRoutes } from './routes/prefill.ts';
import { jobRoutes } from './routes/jobs.ts';
import { materialRoutes } from './routes/materials.ts';
import { adminRoutes } from './routes/admin.ts';
import { outcomeRoutes } from './routes/outcomes.ts';
import { recommendationRoutes } from './routes/recommendations.ts';
import { searchChatRoutes } from './routes/search-chat.ts';
import { outreachRoutes } from './routes/outreach.ts';
import { applicationRoutes } from './routes/applications.ts';
import { NEXT, type AuthedContext, type PublicContext } from './routes/context.ts';
import { sendError } from './http/errors.ts';
import { agentRoutes } from './routes/agents.ts';
import { decisionModelRoutes } from './routes/decision-model.ts';
import { refusedInSupport, SUPPORT_HEADER } from './http/support-mode.ts';

const server = createServer(async (request, response) => {
  setJsonHeaders(response);
  const requestId = randomUUID();
  response.setHeader('x-request-id', requestId);
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  // Request rate, status and duration per module (docs/operations/monitoring.md).
  const startedAt = performance.now();
  response.once('finish', () => metrics.observe(url.pathname, request.method ?? 'GET', response.statusCode, (performance.now() - startedAt) / 1000));
  // Chrome attaches the user's site cookie to extension requests; a bearer token must be the sole credential.
  const sessionToken = readBearerToken(request.headers.authorization) ? undefined : readCookie(request.headers.cookie, COOKIE_NAME);
  const method = request.method ?? 'GET';
  const ip = clientIp(request);
  const configuredExtensionId = process.env.JOBPILOT_EXTENSION_ID ?? '';
  const allowedExtensionOrigin = configuredExtensionId ? `chrome-extension://${configuredExtensionId}` : '';
  const requestOrigin = request.headers.origin;

  // CORS is restricted to the single configured extension ID; it is not an authorization mechanism.
  if (requestOrigin && requestOrigin === allowedExtensionOrigin) {
    response.setHeader('access-control-allow-origin', allowedExtensionOrigin);
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    response.setHeader('access-control-allow-headers', 'Authorization, Content-Type, Idempotency-Key');
    response.setHeader('access-control-max-age', '600');
    response.setHeader('vary', 'Origin');
  }
  if (method === 'OPTIONS') {
    if (requestOrigin !== allowedExtensionOrigin || !allowedExtensionOrigin) {
      return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
    }
    response.statusCode = 204;
    return response.end();
  }

  const publicContext: PublicContext = { request, response, url, method, ip, requestId, sessionToken, requestOrigin, allowedExtensionOrigin };
  if ((await pageRoutes(publicContext)) !== NEXT) return;

  try {
    if ((await extensionTokenRoutes(publicContext)) !== NEXT) return;

  // Checked for signed-out requests too: a hostile page could otherwise post to sign-in (login CSRF), sign-up or
  // password reset from a visitor's browser. Browsers always send Origin on cross-site POSTs; server-to-server
  // callers (the Paystack webhook) send none and are not affected. The extension has its own origin and token.
  const foreignBrowserOrigin = requestOrigin !== undefined && requestOrigin !== allowedExtensionOrigin;
  if ((sessionToken || foreignBrowserOrigin) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !isValidOrigin(requestOrigin, request.headers.host)) {
    return send(response, 403, { error: { code: 'CSRF_REJECTED', message: 'Request origin is not allowed.' } });
  }

    if ((await billingWebhookRoute(publicContext)) !== NEXT) return;
    if ((await telegramWebhookRoute(publicContext)) !== NEXT) return;
    if ((await healthRoutes(publicContext)) !== NEXT) return;
    if ((await authRoutes(publicContext)) !== NEXT) return;
    if ((await googleAuthRoutes(publicContext)) !== NEXT) return;

    const ownSession = await auth.resolveSession(sessionToken);
    const supportId = request.headers[SUPPORT_HEADER];
    const support = typeof supportId === 'string' && ownSession && sessionToken ? await supportAccess.resolve(supportId, sessionToken) : null;
    if (supportId !== undefined) {
      if (!ownSession) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      if (!support) return send(response, 403, { error: { code: 'SUPPORT_ENDED', message: 'Your access to this account has ended.' } });
      if (refusedInSupport(method, url.pathname)) return send(response, 403, { error: { code: 'SUPPORT_NOT_ALLOWED', message: 'Only the account owner can do this.' } });
      // Recorded before it runs, so no change made in someone's account can miss the log.
      if (method !== 'GET' && method !== 'HEAD') await userAdmin.record(support.actorUserId, 'support.change', support.userId, { access: support.id, request: `${method} ${url.pathname}` });
    }
    // From here on the request is the user's, with a user's rights, whoever the admin is.
    const session = support ? { userId: support.userId, tenantId: support.tenantId, expiresAt: support.expiresAt, role: 'USER' as const } : ownSession;
    if ((await sessionRoutes({ ...publicContext, session })) !== NEXT) return;

    // Development-only identity shim; never available in production.
    const bearerToken = readBearerToken(request.headers.authorization);
    // Personal access tokens (jp_pat_…, MCP clients and scripts) and extension tokens are told apart by prefix.
    const usingApiToken = looksLikeApiToken(bearerToken);
    const apiTokenPrincipal = usingApiToken ? await apiTokens.resolve(bearerToken) : null;
    if (usingApiToken && !apiTokenPrincipal) return send(response, 401, { error: { code: 'TOKEN_INVALID', message: 'The access token is invalid, expired or revoked.' } });
    const extensionToken = usingApiToken ? undefined : bearerToken;
    const extensionPrincipal = await extensionAuth.resolveAccessToken(extensionToken);
    const devUserId = !isProduction && process.env.ENABLE_DEV_AUTH !== 'false' ? request.headers['x-dev-user-id'] : undefined;
    const userId = session?.userId ?? extensionPrincipal?.userId ?? apiTokenPrincipal?.userId
      ?? (typeof devUserId === 'string' && devUserId.trim() ? devUserId.trim() : undefined);
    const tenantId = session?.tenantId ?? extensionPrincipal?.tenantId ?? apiTokenPrincipal?.tenantId;
    if (!userId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    // Retention: this user used JobPilot today (signed-in session or extension; not the development shim).
    if ((session && !support) || extensionPrincipal || apiTokenPrincipal) void activity.touch(userId);
    if (apiTokenPrincipal) {
      // Tokens are for programs (MCP servers, scripts), not web pages: a browser Origin means the token leaked into a page.
      if (requestOrigin !== undefined) return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Access tokens cannot be used from a browser page.' } });
      if (!apiTokenAllows(method, url.pathname, apiTokenPrincipal.scopes)) {
        return send(response, 403, { error: { code: 'SCOPE_INVALID', message: 'The access token does not grant this operation.' } });
      }
      if (!await rateLimit(response, `api-token:${apiTokenPrincipal.tokenId}`, 120, 60_000)) return;
      if (!await agents.allows('assistant', userId)) return send(response, 403, { error: { code: 'AGENT_OFF', message: 'AI assistants are turned off for this account. Turn them on under Your agents on the JobPilot dashboard.' } });
    }
    const usingExtensionToken = !session && !!extensionPrincipal;
    if (usingExtensionToken) {
      // Chrome omits Origin on GETs from an extension with host permission; a web page's cross-origin GET still sends one.
      const originAllowed = requestOrigin === `chrome-extension://${extensionPrincipal.extensionId}`
        || (method === 'GET' && requestOrigin === undefined);
      if (!originAllowed) {
        return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
      }
      const canCreateIntake = method === 'POST' && url.pathname === '/api/v1/instant-apply/intakes'
        && extensionPrincipal.scopes.includes('instant_apply:intake:create');
      const canReadSession = method === 'GET' && /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}$/i.test(url.pathname)
        && extensionPrincipal.scopes.includes('instant_apply:sessions:read');
      const canReadFill = method === 'GET' && /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}\/fill-data$/i.test(url.pathname)
        && extensionPrincipal.scopes.includes('instant_apply:fill:read');
      // One-click apply (application/quick-fill.ts): what to fill, plus drafts for open questions when the user allowed them.
      const canQuickFill = method === 'POST' && /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}\/quick-fill$/i.test(url.pathname)
        && extensionPrincipal.scopes.includes('instant_apply:quick_fill');
      if (!canCreateIntake && !canReadSession && !canReadFill && !canQuickFill) {
        return send(response, 403, { error: { code: 'SCOPE_INVALID', message: 'The extension token does not grant this operation.' } });
      }
      if ((canReadSession || canReadFill || canQuickFill) && !await rateLimit(response, `extension-session-read:${tenantId}:${userId}`, 60, 60_000)) return;
    }

    // The admin's own token is withheld in support mode: nothing done for the user may touch the admin's session.
    const authed: AuthedContext = { ...publicContext, sessionToken: support ? undefined : sessionToken, support, session, userId, tenantId, usingExtensionToken, extensionPrincipal, apiTokenPrincipal, role: session?.role ?? 'USER' };
    // Before instantApplyRoutes, which owns the rest of /api/v1/instant-apply/sessions/:id/…
    if ((await outreachRoutes(authed)) !== NEXT) return;
    if ((await instantApplyRoutes(authed)) !== NEXT) return;
    if ((await executionRoutes(authed)) !== NEXT) return;
    if ((await profileRoutes(authed)) !== NEXT) return;
    if ((await billingRoutes(authed)) !== NEXT) return;
    if ((await accountRoutes(authed)) !== NEXT) return;
    if ((await dashboardRoutes(authed)) !== NEXT) return;
    if ((await agentRoutes(authed)) !== NEXT) return;
    if ((await decisionModelRoutes(authed)) !== NEXT) return;
    if ((await resumeRoutes(authed)) !== NEXT) return;
    if ((await autopilotRoutes(authed)) !== NEXT) return;
    if ((await prefillRoutes(authed)) !== NEXT) return;
    if ((await remoteApplyRoutes(authed)) !== NEXT) return;
    if ((await instantApplyHandoffRoutes(authed)) !== NEXT) return;
    if ((await profileEvidenceRoutes(authed)) !== NEXT) return;
    if ((await jobRoutes(authed)) !== NEXT) return;
    if ((await recommendationRoutes(authed)) !== NEXT) return;
    if ((await searchChatRoutes(authed)) !== NEXT) return;
    if ((await materialRoutes(authed)) !== NEXT) return;
    if ((await adminRoutes(authed)) !== NEXT) return;
    if ((await outcomeRoutes(authed)) !== NEXT) return;
    if ((await applicationRoutes(authed)) !== NEXT) return;

    return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  } catch (error) {
    sendError(response, error, requestId);
    if (response.statusCode >= 500) { metrics.error(moduleOf(url.pathname)); errorReporter.capture(error, moduleOf(url.pathname)); }
    return;
  }
});

server.listen(port, host, () => {
  console.log(`JobPilot API listening on ${host}:${port}`);
  // A test-only switch lets recovery tests prove that committed outbox work survives process restart.
  if (enableInlineTestWorker) {
    // Resume durable intake work left pending by a previous process.
    void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.'));
    runPrefillWorker();
    const workerPoll = setInterval(() => {
      void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.'));
      runPrefillWorker();
    }, 5_000);
    workerPoll.unref();
  }
  if (!isProduction) console.log('Local SQLite development persistence enabled. Do not expose this adapter publicly.');
});
function shutdown(): void { server.close(() => { store.close(); process.exit(0); }); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
