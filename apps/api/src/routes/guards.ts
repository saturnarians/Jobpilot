/** Authorization guards shared by route modules. */
import type { ServerResponse } from 'node:http';
import { roleAtLeast, type Role } from '../../../../packages/identity/src/auth-service.ts';
import { auth } from '../composition.ts';
import { safeTokenEqual, send } from '../http/http.ts';
import type { AuthedContext } from './context.ts';

/**
 * True when the signed-in web session holds at least `role`. Sends 403 and returns false otherwise.
 * Extension tokens never qualify: they carry narrow scopes, not the user's role.
 */
export function requireRole(ctx: AuthedContext, role: Role): boolean {
  if (ctx.session && !ctx.usingExtensionToken && roleAtLeast(ctx.role, role)) return true;
  if (role === 'SUPERADMIN') send(ctx.response, 403, { error: { code: 'SUPERADMIN_REQUIRED', message: 'This needs a superadmin account.' } });
  else forbid(ctx.response);
  return false;
}

/**
 * Admin access for operators: an ADMIN (or higher) web session, or the static JOBPILOT_ADMIN_TOKEN header kept for
 * scripts and monitoring. Returns the audit actor, or null after sending 403.
 */
export function requireAdmin(ctx: AuthedContext): string | null {
  if (ctx.session && !ctx.usingExtensionToken && roleAtLeast(ctx.role, 'ADMIN')) return ctx.userId;
  const configured = process.env.JOBPILOT_ADMIN_TOKEN ?? '';
  const header = ctx.request.headers['x-admin-token'];
  const provided = typeof header === 'string' ? header : '';
  if (configured && provided && safeTokenEqual(configured, provided)) return 'admin-token';
  forbid(ctx.response);
  return null;
}

/** Proves the signed-in person is present before a sensitive action. Sends 403 and returns false otherwise. */
export async function reauthenticated(ctx: AuthedContext, tenantId: string, proof: unknown): Promise<boolean> {
  const refuse = (code: string, message: string) => { send(ctx.response, 403, { error: { code, message } }); return false; };
  if (await auth.hasPassword(ctx.userId, tenantId)) {
    return await auth.confirmPassword(ctx.userId, tenantId, proof) || refuse('AUTH_INVALID', 'Password is incorrect.');
  }
  // Google-only accounts have no password to re-check. Require a sign-in from the last 15 minutes (proof the
  // person can still pass Google's checks now) plus the account email typed out.
  if (!await auth.signedInWithin(ctx.sessionToken, 15 * 60_000)) return refuse('REAUTH_REQUIRED', 'Sign in with Google again, then retry within 15 minutes.');
  const email = await auth.emailFor(ctx.userId, tenantId);
  return (!!email && typeof proof === 'string' && proof.trim().toLowerCase() === email) || refuse('AUTH_INVALID', 'Type your account email to confirm.');
}

function forbid(response: ServerResponse): void {
  send(response, 403, { error: { code: 'ADMIN_REQUIRED', message: 'This needs an admin account.' } });
}
