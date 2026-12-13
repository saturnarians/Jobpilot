/**
 * Support access (docs/operations/support-access.md): an admin works inside one user's account for 30 minutes.
 * A grant belongs to the admin's own web session and to one user, whose role must be lower than the admin's. Roles are
 * re-read on every request, so demoting the admin or promoting the user ends the access at once.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { hashToken, roleAtLeast, type Role } from './auth-service.ts';
import { recordAudit, UserAdminError, type UserAdminService } from './user-admin-service.ts';

const SUPPORT_ACCESS_MS = 30 * 60_000;

export interface SupportAccess { id: string; actorUserId: string; actorRole: Role; userId: string; tenantId: string; expiresAt: string }
export interface SupportVisit { reason: string; startedAt: string; endedAt: string }

const outranks = (actor: Role, target: Role): boolean => roleAtLeast(actor, 'ADMIN') && !roleAtLeast(target, actor);

export class SupportAccessService {
  private readonly database: DatabasePort;
  private readonly users: UserAdminService;
  constructor(database: DatabasePort, users: UserAdminService) { this.database = database; this.users = users; }

  async open(actorUserId: string, sessionToken: string, email: unknown, reason: unknown): Promise<{ id: string; email: string; expiresAt: string }> {
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason || cleanReason.length > 500) throw new UserAdminError('VALIDATION', 'Give a reason of up to 500 characters; the user can see it.');
    if (typeof email !== 'string' || !email.trim()) throw new UserAdminError('VALIDATION', 'Give the email of the account.');
    const [actor, target] = [await this.users.findUser(actorUserId), await this.users.findUser(email)];
    if (!outranks(actor.role, target.role)) throw new UserAdminError('FORBIDDEN', 'You can only open accounts with a lower role than yours.');
    const id = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SUPPORT_ACCESS_MS).toISOString();
    await this.database.transaction(async (tx) => {
      await tx.execute(`INSERT INTO support_access (id, actor_user_id, session_hash, target_user_id, reason, created_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, actorUserId, hashToken(sessionToken), target.id, cleanReason, now.toISOString(), expiresAt]);
      await recordAudit(tx, actorUserId, 'support.open', target.id, { reason: cleanReason, access: id });
    });
    return { id, email: target.email, expiresAt };
  }

  /** The live grant `id` for this session, or null when it ended, expired, or the roles no longer permit it. */
  async resolve(id: string, sessionToken: string): Promise<SupportAccess | null> {
    const row = await this.database.queryOne<SupportAccess & { targetRole: Role }>(
      `SELECT g.id, g.actor_user_id AS "actorUserId", a.role AS "actorRole", t.id AS "userId", t.tenant_id AS "tenantId", t.role AS "targetRole", g.expires_at AS "expiresAt"
       FROM support_access g JOIN users a ON a.id = g.actor_user_id AND a.suspended_at IS NULL JOIN users t ON t.id = g.target_user_id
       WHERE g.id = $1 AND g.session_hash = $2 AND g.ended_at IS NULL AND g.expires_at > $3`, [id, hashToken(sessionToken), new Date().toISOString()]);
    if (!row || !outranks(row.actorRole, row.targetRole)) return null;
    const { targetRole: _, ...access } = row;
    return access;
  }

  async close(id: string, sessionToken: string): Promise<void> {
    await this.database.execute('UPDATE support_access SET ended_at = $1 WHERE id = $2 AND session_hash = $3 AND ended_at IS NULL AND expires_at > $1',
      [new Date().toISOString(), id, hashToken(sessionToken)]);
  }

  /** What the user sees on their account page: when an admin was in their account and why, newest first. */
  async visits(userId: string): Promise<SupportVisit[]> {
    return this.database.query(`SELECT reason, created_at AS "startedAt", COALESCE(ended_at, expires_at) AS "endedAt"
      FROM support_access WHERE target_user_id = $1 ORDER BY created_at DESC LIMIT 50`, [userId]);
  }
}
