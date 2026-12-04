/** Routes: health. Each function returns NEXT when the request is not one of its routes. */
import { persistence, service } from '../composition.ts';
import { send } from '../http/http.ts';
import { NEXT, type PublicContext } from './context.ts';

export async function healthRoutes(ctx: PublicContext): Promise<unknown> {
  const { response, url, method } = ctx;
  if (method === 'GET' && url.pathname === '/health') {
  return send(response, 200, { status: 'ok', service: 'jobpilot-api' });
  }

  if (method === 'GET' && url.pathname === '/ready') {
  try {
    await persistence.checkReady();
    return send(response, 200, { status: 'ready', service: 'jobpilot-api' });
  } catch {
    return send(response, 503, { status: 'not_ready', service: 'jobpilot-api' });
  }
  }
  return NEXT;
}
