/**
 * Roles, suspension and the admin audit log (docs/features/google-sign-in.md#roles).
 *
 * Every change made here writes one admin_audit_log row in the same transaction as the change, so the
 * trail cannot miss an action that took effect. `actor` is a user id for web admins, or `cli:<os user>`
 * for the operator CLI.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';
import { ROLES, roleAtLeast, type Role } from './auth-service.ts';

export type UserAdminErrorCode = 'NOT_FOUND' | 'VALIDATION' | 'LAST_ADMIN' | 'SUPERADMIN_REQUIRED' | 'FORBIDDEN';
export class UserAdminError extends Error {
  readonly code: UserAdminErrorCode;
  constructor(code: UserAdminErrorCode, message: string) { super(message); this.code = code; this.name = 'UserAdminError'; }
}

export interface AuditEntry { id: string; actor: string; action: string; targetUserId: string | null; details: Record<string, unknown>; createdAt: string; }

export interface UserSummary {
  id: string; tenantId: string; email: string; role: Role; createdAt: string;
  emailVerifiedAt: string | null; suspendedAt: string | null; hasPassword: boolean; googleLinked: boolean;
}

const USER_COLUMNS = `u.id, u.tenant_id AS "tenantId", u.email, u.role, u.created_at AS "createdAt",
  u.email_verified_at AS "emailVerifiedAt", u.suspended_at AS "suspendedAt",
  CASE WHEN u.password_hash LIKE '%:%' THEN 1 ELSE 0 END AS "hasPassword",
  CASE WHEN EXISTS (SELECT 1 FROM oauth_identities o WHERE o.user_id = u.id AND o.provider = 'google') THEN 1 ELSE 0 END AS "googleLinked"`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class UserAdminService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  /** Finds a user by id or email (case-insensitive). */
  async findUser(reference: string): Promise<UserSummary> {
    const value = reference.trim();
    const row = await this.database.queryOne<UserSummary & { hasPassword: number; googleLinked: number }>(
      `SELECT ${USER_COLUMNS} FROM users u WHERE ${UUID_RE.test(value) ? 'u.id = $1' : 'u.email = $1'}`, [UUID_RE.test(value) ? value : value.toLowerCase()]);
    if (!row) throw new UserAdminError('NOT_FOUND', `No user matches "${value}".`);
    return toSummary(row);
  }

  /** Newest first. `search` matches part of the email. */
  async listUsers(options: { search?: string; limit?: number } = {}): Promise<UserSummary[]> {
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 50)), 1000);
    const search = options.search?.trim().toLowerCase();
    const rows = await this.database.query<UserSummary & { hasPassword: number; googleLinked: number }>(
      `SELECT ${USER_COLUMNS} FROM users u ${search ? "WHERE u.email LIKE $2 ESCAPE '\\'" : ''} ORDER BY u.created_at DESC, u.id LIMIT $1`,
      search ? [limit, `%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`] : [limit]);
    return rows.map(toSummary);
  }

  async setRole(actor: string, userId: string, role: unknown): Promise<void> {
    if (typeof role !== 'string' || !ROLES.includes(role as Role)) throw new UserAdminError('VALIDATION', `Role must be one of ${ROLES.join(', ')}.`);
    await this.database.transaction(async (tx) => {
      const user = await requireUser(tx, userId);
      await changeRole(tx, actor, userId, user.role, role as Role);
    });
  }

  /** Everyone above USER, highest role first. */
  async listAdmins(): Promise<UserSummary[]> {
    const rows = await this.database.query<UserSummary & { hasPassword: number; googleLinked: number }>(
      `SELECT ${USER_COLUMNS} FROM users u WHERE u.role <> 'USER' ORDER BY u.role DESC, u.email`);
    return rows.map(toSummary);
  }

  /**
   * The web version of setRole: a superadmin adds or removes an ADMIN. SUPERADMIN itself is given and taken only by the
   * CLI, so a stolen web session can never make another superadmin or remove the real one.
   */
  async setAdminByWeb(actorUserId: string, email: unknown, role: unknown): Promise<UserSummary> {
    if (typeof email !== 'string' || !email.trim()) throw new UserAdminError('VALIDATION', 'Give the email of the account.');
    if (role !== 'ADMIN' && role !== 'USER') throw new UserAdminError('VALIDATION', 'Role must be ADMIN or USER.');
    const target = await this.findUser(email);
    await this.database.transaction(async (tx) => {
      // Re-read inside the transaction: the caller may have been demoted or suspended since the request began.
      const actor = await requireUser(tx, actorUserId);
      if (actor.role !== 'SUPERADMIN' || actor.suspendedAt) throw new UserAdminError('SUPERADMIN_REQUIRED', 'This needs a superadmin account.');
      const user = await requireUser(tx, target.id);
      if (user.role === 'SUPERADMIN') throw new UserAdminError('VALIDATION', 'Superadmins can only be changed on the server: pnpm admin users role.');
      if (role === 'ADMIN' && (!target.emailVerifiedAt || user.suspendedAt)) throw new UserAdminError('VALIDATION', 'Only an active account with a verified email can become an admin.');
      await changeRole(tx, actorUserId, target.id, user.role, role);
    });
    return { ...target, role };
  }

  async suspend(actor: string, userId: string, reason: string): Promise<void> {
    const cleanReason = reason.trim().slice(0, 500);
    if (!cleanReason) throw new UserAdminError('VALIDATION', 'Give a reason for the suspension; it is kept in the audit log.');
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const user = await requireUser(tx, userId);
      if (user.suspendedAt) return;
      if (user.role !== 'USER') await refuseLastHolder(tx, userId, user.role);
      await tx.execute('UPDATE users SET suspended_at = $1 WHERE id = $2', [now, userId]);
      // Lookups already refuse suspended users; removing credentials as well means unsuspending does not revive them.
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await tx.execute('UPDATE extension_access_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);
      // Personal access tokens (MCP) and the Telegram chat link are credentials too.
      await tx.execute('UPDATE api_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);
      await tx.execute('DELETE FROM telegram_links WHERE user_id = $1', [userId]);
      await tx.execute('DELETE FROM telegram_link_codes WHERE user_id = $1', [userId]);
      await recordAudit(tx, actor, 'user.suspend', userId, { reason: cleanReason });
    });
  }

  /**
   * Marks an email as verified for a user who can't receive the verification email (support), and for CI
   * checks of signed-in pages in production mode. Needs a reason, kept in the audit log.
   */
  async verifyEmail(actor: string, userId: string, reason: string): Promise<void> {
    const cleanReason = reason.trim().slice(0, 500);
    if (!cleanReason) throw new UserAdminError('VALIDATION', 'Give a reason (for example how you confirmed the address); it is kept in the audit log.');
    await this.database.transaction(async (tx) => {
      await requireUser(tx, userId);
      const row = await tx.queryOne<{ verifiedAt: string | null }>('SELECT email_verified_at AS "verifiedAt" FROM users WHERE id = $1', [userId]);
      if (row?.verifiedAt) return;
      await tx.execute('UPDATE users SET email_verified_at = $1 WHERE id = $2', [new Date().toISOString(), userId]);
      await recordAudit(tx, actor, 'user.email.verify', userId, { reason: cleanReason });
    });
  }

  async unsuspend(actor: string, userId: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      const user = await requireUser(tx, userId);
      if (!user.suspendedAt) return;
      await tx.execute('UPDATE users SET suspended_at = NULL WHERE id = $1', [userId]);
      await recordAudit(tx, actor, 'user.unsuspend', userId, {});
    });
  }

  /** For actions whose effect lives elsewhere (plan overrides, exports, deletions), recorded by the caller. */
  async record(actor: string, action: string, targetUserId: string | null, details: Record<string, unknown> = {}): Promise<void> {
    await recordAudit(this.database, actor, action, targetUserId, details);
  }

  async auditLog(limit = 50): Promise<AuditEntry[]> {
    const rows = await this.database.query<{ id: string; actor: string; action: string; targetUserId: string | null; detailsJson: string; createdAt: string }>(
      `SELECT id, actor, action, target_user_id AS "targetUserId", details_json AS "detailsJson", created_at AS "createdAt"
       FROM admin_audit_log ORDER BY created_at DESC, id DESC LIMIT $1`, [Math.min(Math.max(1, Math.trunc(limit)), 500)]);
    return rows.map(({ detailsJson, ...row }) => ({ ...row, details: JSON.parse(detailsJson) as Record<string, unknown> }));
  }
}

function toSummary(row: UserSummary & { hasPassword: number | boolean; googleLinked: number | boolean }): UserSummary {
  return { ...row, hasPassword: Boolean(row.hasPassword), googleLinked: Boolean(row.googleLinked) };
}

async function requireUser(tx: QueryExecutor, userId: string): Promise<{ role: Role; suspendedAt: string | null }> {
  const user = await tx.queryOne<{ role: Role; suspendedAt: string | null }>(
    'SELECT role, suspended_at AS "suspendedAt" FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!user) throw new UserAdminError('NOT_FOUND', 'No user with that id.');
  return user;
}

async function changeRole(tx: QueryExecutor, actor: string, userId: string, from: Role, to: Role): Promise<void> {
  if (from === to) return;
  if (!roleAtLeast(to, from)) await refuseLastHolder(tx, userId, from);
  await tx.execute('UPDATE users SET role = $1 WHERE id = $2', [to, userId]);
  await recordAudit(tx, actor, 'user.role.set', userId, { from, to });
}

/** Refuses to leave nobody active with this role or a higher one, so the web admin cannot lock itself out. The CLI can still recover. */
async function refuseLastHolder(tx: QueryExecutor, leavingUserId: string, role: Role): Promise<void> {
  const holders = await tx.query<{ role: Role }>("SELECT role FROM users WHERE role <> 'USER' AND suspended_at IS NULL AND id <> $1", [leavingUserId]);
  if (!holders.some((holder) => roleAtLeast(holder.role, role))) {
    throw new UserAdminError('LAST_ADMIN', `This is the last active ${role === 'SUPERADMIN' ? 'superadmin' : 'admin'}; promote another user first.`);
  }
}

/** One audit row. Call it inside the transaction that makes the change. */
export async function recordAudit(tx: Pick<QueryExecutor, 'execute'>, actor: string, action: string, targetUserId: string | null, details: Record<string, unknown>): Promise<void> {
  await tx.execute('INSERT INTO admin_audit_log (id, actor, action, target_user_id, details_json, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), actor, action, targetUserId, JSON.stringify(details), new Date().toISOString()]);
}
