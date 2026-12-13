/** Routes: admin. Each function returns NEXT when the request is not one of its routes. */
import { agents, supportAccess, fillAccuracy, matchCoach, matchStats, persistence, retention, systemStatus, userAdmin } from '../composition.ts';
import { boundedInteger, rateLimit, readJson, send } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { reauthenticated, requireAdmin, requireRole } from './guards.ts';

export async function adminRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, session, sessionToken } = ctx;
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

  // Support access (docs/operations/support-access.md): open one lower-ranked account for 30 minutes. A web session only.
  if (url.pathname === '/api/v1/admin/support-access' && method === 'POST') {
    if (!requireRole(ctx, 'ADMIN')) return;
    if (!await rateLimit(response, `support-access:${userId}`, 10, 15 * 60_000)) return;
    const body = await readJson(request);
    if (!await reauthenticated(ctx, session!.tenantId, body.password)) return;
    return send(response, 201, { data: await supportAccess.open(userId, sessionToken!, body.email, body.reason) });
  }
  const supportMatch = url.pathname.match(/^\/api\/v1\/admin\/support-access\/([0-9a-f-]{36})$/i);
  if (supportMatch && method === 'DELETE') {
    if (!requireRole(ctx, 'ADMIN')) return;
    await supportAccess.close(supportMatch[1], sessionToken!);
    return send(response, 200, { data: { ended: true } });
  }

  // Agents (docs/features/agents.md): the server switch, and allowing or blocking one for a single user.
  const agentMatch = url.pathname.match(/^\/api\/v1\/admin\/agents(?:\/([a-z]{1,20})(\/users)?)?$/);
  if (agentMatch && (agentMatch[1] ? method === 'PUT' : method === 'GET')) {
    if (!requireRole(ctx, 'ADMIN')) return;
    if (agentMatch[1]) {
      const body = await readJson(request);
      if (agentMatch[2]) await agents.setAllowed(userId, agentMatch[1], body.email, body.allowed);
      else await agents.setForServer(userId, agentMatch[1], body.enabled);
    }
    return send(response, 200, { data: await agents.forAdmins() });
  }

  // Superadmins add and remove admins. A web session only (never the static token), with the password on every change.
  if (url.pathname === '/api/v1/admin/admins' && (method === 'GET' || method === 'POST')) {
    if (!requireRole(ctx, 'SUPERADMIN')) return;
    if (method === 'GET') {
      const admins = await userAdmin.listAdmins();
      return send(response, 200, { data: admins.map(({ id, email, role, suspendedAt, hasPassword }) => ({ email, role, suspended: !!suspendedAt, you: id === userId, hasPassword })) });
    }
    if (!await rateLimit(response, `admin-roles:${userId}`, 10, 15 * 60_000)) return;
    const body = await readJson(request);
    if (!await reauthenticated(ctx, session!.tenantId, body.password)) return;
    const changed = await userAdmin.setAdminByWeb(userId, body.email, body.role);
    return send(response, 200, { data: { email: changed.email, role: changed.role } });
  }

  return NEXT;
}
