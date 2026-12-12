/**
 * Roles, suspension and the admin audit log (docs/features/google-sign-in.md#roles).
 *
 * Every change made here writes one admin_audit_log row in the same transaction as the change, so the
 * trail cannot miss an action that took effect. `actor` is a user id for web admins, or `cli:<os user>`
 * for the operator CLI.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';
import { ROLES, type Role } from './auth-service.ts';

export type UserAdminErrorCode = 'NOT_FOUND' | 'VALIDATION' | 'LAST_ADMIN';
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
      if (user.role === role) return;
      if (user.role === 'ADMIN') await refuseLastAdmin(tx, userId);
      await tx.execute('UPDATE users SET role = $1 WHERE id = $2', [role, userId]);
      await audit(tx, actor, 'user.role.set', userId, { from: user.role, to: role });
    });
  }

  async suspend(actor: string, userId: string, reason: string): Promise<void> {
    const cleanReason = reason.trim().slice(0, 500);
    if (!cleanReason) throw new UserAdminError('VALIDATION', 'Give a reason for the suspension; it is kept in the audit log.');
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const user = await requireUser(tx, userId);
      if (user.suspendedAt) return;
      if (user.role === 'ADMIN') await refuseLastAdmin(tx, userId);
      await tx.execute('UPDATE users SET suspended_at = $1 WHERE id = $2', [now, userId]);
      // Lookups already refuse suspended users; removing credentials as well means unsuspending does not revive them.
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await tx.execute('UPDATE extension_access_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);
      // Personal access tokens (MCP) and the Telegram chat link are credentials too.
      await tx.execute('UPDATE api_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);
      await tx.execute('DELETE FROM telegram_links WHERE user_id = $1', [userId]);
      await audit(tx, actor, 'user.suspend', userId, { reason: cleanReason });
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
      await audit(tx, actor, 'user.email.verify', userId, { reason: cleanReason });
    });
  }

  async unsuspend(actor: string, userId: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      const user = await requireUser(tx, userId);
      if (!user.suspendedAt) return;
      await tx.execute('UPDATE users SET suspended_at = NULL WHERE id = $1', [userId]);
      await audit(tx, actor, 'user.unsuspend', userId, {});
    });
  }

  /** For actions whose effect lives elsewhere (plan overrides, exports, deletions), recorded by the caller. */
  async record(actor: string, action: string, targetUserId: string | null, details: Record<string, unknown> = {}): Promise<void> {
    await audit(this.database, actor, action, targetUserId, details);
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

/** Keeps at least one active admin, so the web admin surface cannot lock itself out. The CLI can still recover. */
async function refuseLastAdmin(tx: QueryExecutor, leavingUserId: string): Promise<void> {
  const others = await tx.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM users WHERE role = 'ADMIN' AND suspended_at IS NULL AND id <> $1", [leavingUserId]);
  if (Number(others?.count ?? 0) === 0) throw new UserAdminError('LAST_ADMIN', 'This is the last active admin; promote another user first.');
}

async function audit(tx: Pick<QueryExecutor, 'execute'>, actor: string, action: string, targetUserId: string | null, details: Record<string, unknown>): Promise<void> {
  await tx.execute('INSERT INTO admin_audit_log (id, actor, action, target_user_id, details_json, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), actor, action, targetUserId, JSON.stringify(details), new Date().toISOString()]);
}
