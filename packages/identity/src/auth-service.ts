import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { SqliteStore, StoredSession, StoredUser } from '../../persistence/src/sqlite-store.ts';

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const ACCOUNT_TOKEN_TTL_MS = 1000 * 60 * 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type IdentityErrorCode = 'VALIDATION' | 'AUTH_INVALID' | 'EMAIL_TAKEN' | 'SESSION_INVALID' | 'TOKEN_INVALID';
export class IdentityError extends Error {
  readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode) { super(code); this.code = code; this.name = 'IdentityError'; }
}

export interface IssuedAccountToken { token: string; userId: string; email: string; expiresAt: string; }
export interface LoginResult { token: string; expiresAt: string; userId: string; tenantId: string; }

export class AuthService {
  private readonly store: SqliteStore;
  constructor(store: SqliteStore) { this.store = store; }

  register(emailInput: unknown, passwordInput: unknown): { userId: string; tenantId: string; verification: IssuedAccountToken } {
    const email = normalizeEmail(emailInput);
    validatePassword(passwordInput);
    const userId = randomUUID();
    const tenantId = randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(passwordInput as string);
    try {
      this.store.db.exec('BEGIN IMMEDIATE');
      this.store.db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run(tenantId, `${email} workspace`, now);
      this.store.db.prepare('INSERT INTO users (id, email, password_hash, tenant_id, created_at, email_verified_at) VALUES (?, ?, ?, ?, ?, NULL)').run(userId, email, passwordHash, tenantId, now);
      this.store.db.exec('COMMIT');
    } catch (error) {
      try { this.store.db.exec('ROLLBACK'); } catch { /* transaction may not have started */ }
      if (String(error).toLowerCase().includes('unique')) throw new IdentityError('EMAIL_TAKEN');
      throw error;
    }
    return { userId, tenantId, verification: this.issueAccountToken(userId, email, 'EMAIL_VERIFY') };
  }

  login(emailInput: unknown, passwordInput: unknown): LoginResult {
    if (typeof emailInput !== 'string' || typeof passwordInput !== 'string') throw new IdentityError('AUTH_INVALID');
    const user = this.store.db.prepare(`SELECT id, email, password_hash AS passwordHash, tenant_id AS tenantId,
      created_at AS createdAt, email_verified_at AS emailVerifiedAt FROM users WHERE email = ? COLLATE NOCASE`).get(emailInput.trim()) as StoredUser | undefined;
    // Do the same expensive password operation for missing accounts to reduce timing-based account discovery.
    const passwordOkay = user ? verifyPassword(passwordInput, user.passwordHash) : verifyPassword(passwordInput, DUMMY_PASSWORD_HASH);
    if (!user || !passwordOkay) throw new IdentityError('AUTH_INVALID');
    if (!user.emailVerifiedAt) throw new IdentityError('AUTH_INVALID');
    return this.createSession(user.id, user.tenantId);
  }

  verifyEmail(tokenInput: unknown): void {
    const token = requireToken(tokenInput);
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.findAccountToken(token, 'EMAIL_VERIFY');
      this.store.db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL').run(new Date().toISOString(), row.userId);
      this.store.db.prepare('UPDATE account_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(new Date().toISOString(), hashToken(token));
      this.store.db.prepare("DELETE FROM account_tokens WHERE user_id = ? AND purpose = 'EMAIL_VERIFY'").run(row.userId);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  requestEmailVerification(emailInput: unknown): IssuedAccountToken | null {
    if (typeof emailInput !== 'string' || !EMAIL_RE.test(emailInput.trim()) || emailInput.trim().length > 254) return null;
    const user = this.store.db.prepare('SELECT id, email, email_verified_at AS emailVerifiedAt FROM users WHERE email = ? COLLATE NOCASE').get(emailInput.trim().toLowerCase()) as { id: string; email: string; emailVerifiedAt: string | null } | undefined;
    if (!user || user.emailVerifiedAt) return null;
    this.store.db.prepare("DELETE FROM account_tokens WHERE user_id = ? AND purpose = 'EMAIL_VERIFY'").run(user.id);
    return this.issueAccountToken(user.id, user.email, 'EMAIL_VERIFY');
  }

  requestPasswordReset(emailInput: unknown): IssuedAccountToken | null {
    if (typeof emailInput !== 'string' || !EMAIL_RE.test(emailInput.trim()) || emailInput.trim().length > 254) return null;
    const user = this.store.db.prepare('SELECT id, email FROM users WHERE email = ? COLLATE NOCASE').get(emailInput.trim().toLowerCase()) as { id: string; email: string } | undefined;
    if (!user) return null;
    this.store.db.prepare("DELETE FROM account_tokens WHERE user_id = ? AND purpose = 'PASSWORD_RESET'").run(user.id);
    return this.issueAccountToken(user.id, user.email, 'PASSWORD_RESET');
  }

  resetPassword(tokenInput: unknown, passwordInput: unknown): void {
    const token = requireToken(tokenInput);
    validatePassword(passwordInput);
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.findAccountToken(token, 'PASSWORD_RESET');
      this.store.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(passwordInput as string), row.userId);
      this.store.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.userId);
      const revokedAt = new Date().toISOString();
      this.store.db.prepare('UPDATE extension_access_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(revokedAt, row.userId);
      this.store.db.prepare('UPDATE extension_authorization_codes SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL').run(revokedAt, row.userId);
      this.store.db.prepare('DELETE FROM account_tokens WHERE user_id = ?').run(row.userId);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  resolveSession(token: string | undefined): StoredSession | null {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    const session = this.store.db.prepare('SELECT user_id AS userId, tenant_id AS tenantId, expires_at AS expiresAt FROM sessions WHERE token_hash = ?').get(hash) as StoredSession | undefined;
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= Date.now()) { this.store.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash); return null; }
    return session;
  }

  renewSession(token: string | undefined): LoginResult | null {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.store.db.prepare('SELECT user_id AS userId, tenant_id AS tenantId, expires_at AS expiresAt FROM sessions WHERE token_hash = ?').get(hash) as StoredSession | undefined;
      if (!current || Date.parse(current.expiresAt) <= Date.now()) {
        this.store.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
        this.store.db.exec('COMMIT');
        return null;
      }
      this.store.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      const renewed = this.createSession(current.userId, current.tenantId);
      this.store.db.exec('COMMIT');
      return renewed;
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  logout(token: string | undefined): void {
    if (token && token.length <= 256) this.store.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }

  private createSession(userId: string, tenantId: string): LoginResult {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    this.store.db.prepare('INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), userId, tenantId, expiresAt, new Date().toISOString());
    return { token, expiresAt, userId, tenantId };
  }

  private issueAccountToken(userId: string, email: string, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): IssuedAccountToken {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ACCOUNT_TOKEN_TTL_MS).toISOString();
    this.store.db.prepare('INSERT INTO account_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), userId, purpose, expiresAt, new Date().toISOString());
    return { token, userId, email, expiresAt };
  }

  private findAccountToken(token: string, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): { userId: string } {
    const row = this.store.db.prepare(`SELECT user_id AS userId, expires_at AS expiresAt, used_at AS usedAt FROM account_tokens WHERE token_hash = ? AND purpose = ?`)
      .get(hashToken(token), purpose) as { userId: string; expiresAt: string; usedAt: string | null } | undefined;
    if (!row || row.usedAt || Date.parse(row.expiresAt) <= Date.now()) throw new IdentityError('TOKEN_INVALID');
    return { userId: row.userId };
  }
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string' || !EMAIL_RE.test(value.trim()) || value.trim().length > 254) throw new IdentityError('VALIDATION');
  return value.trim().toLowerCase();
}
function validatePassword(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < 12 || value.length > 256) throw new IdentityError('VALIDATION');
}
function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function requireToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 256) throw new IdentityError('TOKEN_INVALID');
  return value;
}
const DUMMY_PASSWORD_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;
