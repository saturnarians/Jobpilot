/** Routes: extension-auth. Each function returns NEXT when the request is not one of its routes. */
import { auth, extensionAuth } from '../composition.ts';
import { readBearerToken, rateLimit, send, readJson } from '../http/http.ts';
import { NEXT, type PublicContext } from './context.ts';

export async function extensionTokenRoutes(ctx: PublicContext): Promise<unknown> {
  const { request, response, url, method, ip, requestOrigin, allowedExtensionOrigin } = ctx;
  if (method === 'POST' && url.pathname === '/api/v1/extension/auth/exchange') {
  if (requestOrigin !== allowedExtensionOrigin || !allowedExtensionOrigin) {
    return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
  }
  if (!await rateLimit(response, `extension-exchange:${ip}`, 10, 60_000)) return;
  const body = await readJson(request);
  const issued = await extensionAuth.exchange({
    code: body.code, codeVerifier: body.codeVerifier, extensionId: body.extensionId,
    redirectUri: body.redirectUri, nonce: body.nonce,
  });
  return send(response, 200, { data: issued });
  }

  if (method === 'POST' && url.pathname === '/api/v1/extension/auth/revoke') {
  const token = readBearerToken(request.headers.authorization);
  const principal = await extensionAuth.resolveAccessToken(token);
  if (!token || !principal) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Extension session is invalid.' } });
  if (requestOrigin !== `chrome-extension://${principal.extensionId}`) {
    return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
  }
  await extensionAuth.revokeAccessToken(token);
  return send(response, 200, { data: { revoked: true } });
  }

  return NEXT;
}
