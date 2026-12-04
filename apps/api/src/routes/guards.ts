/** Authorization guards shared by route modules. */
import type { ServerResponse } from 'node:http';
import type { Role } from '../../../../packages/identity/src/auth-service.ts';
import { safeTokenEqual, send } from '../http/http.ts';
import type { AuthedContext } from './context.ts';

const RANK: Record<Role, number> = { USER: 0, ADMIN: 1 };

/**
 * True when the signed-in web session holds at least `role`. Sends 403 and returns false otherwise.
 * Extension tokens never qualify: they carry narrow scopes, not the user's role.
 */
export function requireRole(ctx: AuthedContext, role: Role): boolean {
  if (ctx.session && !ctx.usingExtensionToken && RANK[ctx.role] >= RANK[role]) return true;
  forbid(ctx.response);
  return false;
}

/**
 * Admin access for operators: an ADMIN web session, or the static JOBPILOT_ADMIN_TOKEN header kept for
 * scripts and monitoring. Returns the audit actor, or null after sending 403.
 */
export function requireAdmin(ctx: AuthedContext): string | null {
  if (ctx.session && !ctx.usingExtensionToken && ctx.role === 'ADMIN') return ctx.userId;
  const configured = process.env.JOBPILOT_ADMIN_TOKEN ?? '';
  const header = ctx.request.headers['x-admin-token'];
  const provided = typeof header === 'string' ? header : '';
  if (configured && provided && safeTokenEqual(configured, provided)) return 'admin-token';
  forbid(ctx.response);
  return null;
}

function forbid(response: ServerResponse): void {
  send(response, 403, { error: { code: 'ADMIN_REQUIRED', message: 'This needs an admin account.' } });
}
