/** Routes: auth. Each function returns NEXT when the request is not one of its routes. */
import { auth, extensionAuth, isProduction } from '../composition.ts';
import { rateLimit, send, setSessionCookie, clearSessionCookie, readJson, rememberedSession } from '../http/http.ts';
import { deliverAccountExistsNotice, deliverAccountToken, sendInBackground } from '../application/account-tokens.ts';
import { NEXT, type PublicContext, type SessionContext } from './context.ts';

export async function authRoutes(ctx: PublicContext): Promise<unknown> {
  const { request, response, url, method, ip, sessionToken, requestId } = ctx;
  if (method === 'POST' && url.pathname === '/api/v1/auth/register') {
    if (!await rateLimit(response, `register:${ip}`, 5, 60 * 60_000)) return;
    const body = await readJson(request);
    // One answer for every outcome (new, unverified, or already registered), so this endpoint cannot be used to
    // test which emails have accounts. The inbox gets the specifics. See docs/features/accounts.md.
    const outcome = await auth.signUp(body.email, body.password);
    sendInBackground('sign-up', requestId, () => outcome.kind === 'EXISTS'
      ? deliverAccountExistsNotice(outcome.email) : deliverAccountToken('EMAIL_VERIFY', outcome.verification));
    return send(response, 202, { data: { verificationRequired: true,
      ...(!isProduction && outcome.kind !== 'EXISTS' ? { developmentVerificationToken: outcome.verification.token } : {}) } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/verify-email') {
    if (!await rateLimit(response, `verify:${ip}`, 20, 60 * 60_000)) return;
    const body = await readJson(request);
    await auth.verifyEmail(body.token);
    return send(response, 200, { data: { verified: true } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/verification/resend') {
    if (!await rateLimit(response, `verify-resend:${ip}`, 3, 15 * 60_000)) return;
    const body = await readJson(request);
    const issued = await auth.requestEmailVerification(body.email);
    if (issued) sendInBackground('verification-resend', requestId, () => deliverAccountToken('EMAIL_VERIFY', issued));
    return send(response, 202, { data: { accepted: true, ...(!isProduction && issued ? { developmentVerificationToken: issued.token } : {}) } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/login') {
    if (!await rateLimit(response, `login:${ip}`, 10, 15 * 60_000)) return;
    const body = await readJson(request);
    const login = await auth.login(body.email, body.password);
    // Clients that do not send `remember` (the extension, scripts) keep the lasting cookie they always had.
    setSessionCookie(response, login.token, login.expiresAt, body.remember !== false);
    return send(response, 200, { data: { userId: login.userId, tenantId: login.tenantId, expiresAt: login.expiresAt } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset/request') {
    if (!await rateLimit(response, `password-reset:${ip}`, 5, 15 * 60_000)) return;
    const body = await readJson(request);
    const issued = await auth.requestPasswordReset(body.email);
    if (issued) sendInBackground('password-reset', requestId, () => deliverAccountToken('PASSWORD_RESET', issued));
    // Always the same public response, regardless of whether the email exists.
    return send(response, 202, { data: { accepted: true,
      ...(!isProduction && issued ? { developmentResetToken: issued.token } : {}) } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset/confirm') {
    if (!await rateLimit(response, `password-reset-confirm:${ip}`, 10, 15 * 60_000)) return;
    const body = await readJson(request);
    await auth.resetPassword(body.token, body.password);
    return send(response, 200, { data: { passwordReset: true, sessionsRevoked: true } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/logout') {
    const currentSession = await auth.resolveSession(sessionToken);
    if (currentSession) await extensionAuth.revokeUserCredentials(currentSession.userId, currentSession.tenantId);
    await auth.logout(sessionToken);
    clearSessionCookie(response);
    return send(response, 200, { data: { loggedOut: true } });
  }

  if (method === 'POST' && url.pathname === '/api/v1/auth/renew') {
    if (!await rateLimit(response, `session-renew:${ip}`, 30, 15 * 60_000)) return;
    if (!sessionToken) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    const renewed = await auth.renewSession(sessionToken);
    if (!renewed) { clearSessionCookie(response); return send(response, 401, { error: { code: 'SESSION_INVALID', message: 'Sign in to continue.' } }); }
    setSessionCookie(response, renewed.token, renewed.expiresAt, rememberedSession(request));
    return send(response, 200, { data: { userId: renewed.userId, tenantId: renewed.tenantId, expiresAt: renewed.expiresAt } });
  }

  return NEXT;
}

export async function sessionRoutes(ctx: SessionContext): Promise<unknown> {
  const { request, response, url, method, session } = ctx;
  if (method === 'POST' && url.pathname === '/api/v1/extension/authorization-codes') {
    if (!session) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to authorize the browser extension.' } });
    if (!await rateLimit(response, `extension-authorize:${session.tenantId}:${session.userId}`, 5, 60_000)) return;
    const body = await readJson(request);
    const issued = await extensionAuth.issueAuthorizationCode(session.userId, session.tenantId, {
      extensionId: body.extensionId, redirectUri: body.redirectUri, nonce: body.nonce,
      codeChallenge: body.codeChallenge, scopes: body.scopes,
    });
    return send(response, 201, { data: issued });
  }
  if (method === 'GET' && url.pathname === '/api/v1/auth/me') {
    if (!session) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    return send(response, 200, { data: { userId: session.userId, tenantId: session.tenantId, expiresAt: session.expiresAt, role: session.role } });
  }

  return NEXT;
}
