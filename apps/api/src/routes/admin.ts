/** Routes: admin. Each function returns NEXT when the request is not one of its routes. */
import { fillAccuracy, matchCoach, matchStats, persistence, retention, systemStatus, userAdmin } from '../composition.ts';
import { boundedInteger, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { requireAdmin } from './guards.ts';

export async function adminRoutes(ctx: AuthedContext): Promise<unknown> {
  const { response, url, method } = ctx;
  if (!url.pathname.startsWith('/api/v1/admin/')) return NEXT;

  if (url.pathname === '/api/v1/admin/job-sources/health' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await persistence.listJobSources() });
  }

  // Totals across users by portal and site; no user ids or field values (docs/features/fill-accuracy.md).
  if (url.pathname === '/api/v1/admin/accuracy' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await fillAccuracy.forOperators(boundedInteger(url.searchParams.get('days'), 30, 1, 365)) });
  }

  // Per-module status, queues and heartbeats (docs/operations/monitoring.md). 503 when anything is DOWN.
  if (url.pathname === '/api/v1/admin/status' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    const report = await systemStatus.report();
    return send(response, report.level === 'DOWN' ? 503 : 200, { data: report });
  }

  // Signup cohorts and active users; totals only (docs/operations/monitoring.md#retention).
  if (url.pathname === '/api/v1/admin/retention' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await retention.report(boundedInteger(url.searchParams.get('weeks'), 8, 1, 26)) });
  }

  // Matches per user: median, spread and users with none (docs/operations/monitoring.md#matches). Totals only.
  if (url.pathname === '/api/v1/admin/matches' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    const days = boundedInteger(url.searchParams.get('days'), 7, 1, 90);
    return send(response, 200, { data: { ...await matchStats.report(days), coach: await matchCoach.stats(days) } });
  }

  if (url.pathname === '/api/v1/admin/audit-log' && method === 'GET') {
    if (!requireAdmin(ctx)) return;
    return send(response, 200, { data: await userAdmin.auditLog(boundedInteger(url.searchParams.get('limit'), 50, 1, 500)) });
  }

  return NEXT;
}
