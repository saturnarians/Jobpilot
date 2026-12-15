/** Routes: Google sign-in (OpenID Connect). Each function returns NEXT when the request is not one of its routes. */
import { auth, googleSignIn, isProduction } from '../composition.ts';
import { appendSetCookie, rateLimit, readCookie, safeReturnTo, send, sendHtml, setSessionCookie } from '../http/http.ts';
import { renderSignedInPage } from '../pages/signed-in.ts';
import { IdentityError } from '../../../../packages/identity/src/auth-service.ts';
import { GoogleSignInError } from '../../../../packages/identity/src/google-sign-in-service.ts';
import { NEXT, type PublicContext } from './context.ts';
import { logger } from '../http/log.ts';

const STATE_COOKIE = 'jobpilot_google_state';

/**
 * Binds a sign-in attempt to this browser. SameSite=Lax (not Strict) because it must ride along on Google's
 * top-level redirect back to us; it is scoped to the Google routes and lives ten minutes.
 */
function stateCookie(value: string, maxAgeSeconds: number): string {
  return `${STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/v1/auth/google; Max-Age=${maxAgeSeconds}${isProduction ? '; Secure' : ''}`;
}

export async function googleAuthRoutes(ctx: PublicContext): Promise<unknown> {
  const { request, response, url, method, ip, sessionToken, requestId } = ctx;
  const isStart = url.pathname === '/api/v1/auth/google/start';
  const isCallback = url.pathname === '/api/v1/auth/google/callback';
  if (method !== 'GET' || (!isStart && !isCallback)) return NEXT;
  if (!googleSignIn) return send(response, 404, { error: { code: 'GOOGLE_SIGNIN_DISABLED', message: 'Google sign-in is not configured on this server.' } });

  if (isStart) {
    if (!await rateLimit(response, `google-start:${ip}`, 20, 15 * 60_000)) return;
    const started = await googleSignIn.start(safeReturnTo(url.searchParams.get('returnTo')));
    appendSetCookie(response, stateCookie(started.state, 600));
    response.statusCode = 302;
    response.setHeader('cache-control', 'no-store');
    response.setHeader('location', started.authorizationUrl.toString());
    return response.end();
  }

  if (!await rateLimit(response, `google-callback:${ip}`, 30, 15 * 60_000)) return;
  const browserState = readCookie(request.headers.cookie, STATE_COOKIE);
  appendSetCookie(response, stateCookie('', 0)); // Spent either way.
  try {
    const result = await googleSignIn.finish(url.search.slice(1), browserState);
    // A fresh session replaces any session this browser already had (no session fixation).
    if (sessionToken) await auth.logout(sessionToken);
    setSessionCookie(response, result.token, result.expiresAt);
    const page = renderSignedInPage(result.returnTo);
    return sendHtml(response, page.html, page.nonce);
  } catch (error) {
    const code = error instanceof IdentityError && error.code === 'ACCOUNT_SUSPENDED' ? 'suspended'
      : error instanceof GoogleSignInError && error.code === 'EMAIL_UNVERIFIED' ? 'email_unverified'
      : error instanceof GoogleSignInError || error instanceof IdentityError ? 'google' : null;
    if (code === null) throw error; // Unexpected: the shared error handler logs it with the request id.
    if (code === 'google') logger.warn({ requestId, reason: (error as GoogleSignInError).code }, 'Google sign-in rejected');
    response.statusCode = 302;
    response.setHeader('cache-control', 'no-store');
    response.setHeader('location', `/login?error=${code}`);
    return response.end();
  }
}
