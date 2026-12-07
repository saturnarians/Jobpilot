/** Routes: health. Each function returns NEXT when the request is not one of its routes. */
import { metrics, metricsToken, persistence } from '../composition.ts';
import { metricsAuthorized } from '../../../../packages/observability/src/metrics.ts';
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
  // Prometheus scrapes this over the private network with a bearer token; Caddy never forwards it
  // (deploy/Caddyfile). Without JOBPILOT_METRICS_TOKEN it does not exist.
  if (method === 'GET' && url.pathname === '/metrics') {
    if (!metricsToken) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
    if (!metricsAuthorized(ctx.request.headers.authorization, metricsToken)) {
      response.setHeader('www-authenticate', 'Bearer');
      return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Metrics need the bearer token.' } });
    }
    const { contentType, body } = await metrics.render();
    response.statusCode = 200;
    response.setHeader('content-type', contentType);
    response.setHeader('cache-control', 'no-store');
    return response.end(body);
  }
  return NEXT;
}
