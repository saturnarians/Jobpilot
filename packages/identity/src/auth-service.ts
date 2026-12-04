import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';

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
export interface StoredSession { userId: string; tenantId: string; expiresAt: string; }

interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  tenantId: string;
  createdAt: string;
  emailVerifiedAt?: string | null;
}

/** Authentication persistence is asynchronous and database-agnostic. */
export class AuthService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async register(emailInput: unknown, passwordInput: unknown): Promise<{ userId: string; tenantId: string; verification: IssuedAccountToken }> {
    const email = normalizeEmail(emailInput);
    validatePassword(passwordInput);
    const userId = randomUUID();
    const tenantId = randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(passwordInput);
    const verification = issueToken(userId, email, 'EMAIL_VERIFY');
    try {
      await this.database.transaction(async (tx) => {
        await tx.execute('INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3)', [tenantId, `${email} workspace`, now]);
        await tx.execute('INSERT INTO users (id, email, password_hash, tenant_id, created_at, email_verified_at) VALUES ($1, $2, $3, $4, $5, NULL)',
          [userId, email, passwordHash, tenantId, now]);
        await insertAccountToken(tx, verification, 'EMAIL_VERIFY', now);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new IdentityError('EMAIL_TAKEN');
      throw error;
    }
    return { userId, tenantId, verification };
  }

  async login(emailInput: unknown, passwordInput: unknown): Promise<LoginResult> {
    if (typeof emailInput !== 'string' || typeof passwordInput !== 'string') throw new IdentityError('AUTH_INVALID');
    const user = await this.database.queryOne<StoredUser>(`SELECT id, email, password_hash AS "passwordHash", tenant_id AS "tenantId",
      created_at AS "createdAt", email_verified_at AS "emailVerifiedAt" FROM users WHERE email = $1`, [emailInput.trim().toLowerCase()]);
    const passwordOkay = user ? verifyPassword(passwordInput, user.passwordHash) : verifyPassword(passwordInput, DUMMY_PASSWORD_HASH);
    if (!user || !passwordOkay || !user.emailVerifiedAt) throw new IdentityError('AUTH_INVALID');
    return this.createSession(user.id, user.tenantId);
  }

  /** Re-checks the signed-in user's password before a destructive action such as account deletion. */
  async confirmPassword(userId: string, tenantId: string, passwordInput: unknown): Promise<boolean> {
    const user = await this.database.queryOne<{ passwordHash: string }>('SELECT password_hash AS "passwordHash" FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId]);
    if (typeof passwordInput !== 'string') return false;
    return user ? verifyPassword(passwordInput, user.passwordHash) : verifyPassword(passwordInput, DUMMY_PASSWORD_HASH) && false;
  }

  async emailFor(userId: string, tenantId: string): Promise<string | null> {
    return (await this.database.queryOne<{ email: string }>('SELECT email FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId]))?.email ?? null;
  }

  async verifyEmail(tokenInput: unknown): Promise<void> {
    const token = requireToken(tokenInput);
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const row = await findAccountToken(tx, token, 'EMAIL_VERIFY');
      const verified = await tx.execute('UPDATE users SET email_verified_at = $1 WHERE id = $2 AND email_verified_at IS NULL', [now, row.userId]);
      if (!verified.changes) throw new IdentityError('TOKEN_INVALID');
      await tx.execute('UPDATE account_tokens SET used_at = $1 WHERE token_hash = $2 AND used_at IS NULL', [now, hashToken(token)]);
      await tx.execute("DELETE FROM account_tokens WHERE user_id = $1 AND purpose = 'EMAIL_VERIFY'", [row.userId]);
    });
  }

  async requestEmailVerification(emailInput: unknown): Promise<IssuedAccountToken | null> {
    if (typeof emailInput !== 'string' || !EMAIL_RE.test(emailInput.trim()) || emailInput.trim().length > 254) return null;
    const user = await this.database.queryOne<{ id: string; email: string; emailVerifiedAt: string | null }>(
      'SELECT id, email, email_verified_at AS "emailVerifiedAt" FROM users WHERE email = $1', [emailInput.trim().toLowerCase()]);
    if (!user || user.emailVerifiedAt) return null;
    return this.issueAccountToken(user.id, user.email, 'EMAIL_VERIFY');
  }

  async requestPasswordReset(emailInput: unknown): Promise<IssuedAccountToken | null> {
    if (typeof emailInput !== 'string' || !EMAIL_RE.test(emailInput.trim()) || emailInput.trim().length > 254) return null;
    const user = await this.database.queryOne<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE email = $1', [emailInput.trim().toLowerCase()]);
    if (!user) return null;
    return this.issueAccountToken(user.id, user.email, 'PASSWORD_RESET');
  }

  async resetPassword(tokenInput: unknown, passwordInput: unknown): Promise<void> {
    const token = requireToken(tokenInput);
    validatePassword(passwordInput);
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const row = await findAccountToken(tx, token, 'PASSWORD_RESET');
      await tx.execute('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(passwordInput), row.userId]);
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [row.userId]);
      await tx.execute('UPDATE extension_access_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, row.userId]);
      await tx.execute('UPDATE extension_authorization_codes SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL', [now, row.userId]);
      await tx.execute('DELETE FROM account_tokens WHERE user_id = $1', [row.userId]);
    });
  }

  async resolveSession(token: string | undefined): Promise<StoredSession | null> {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    const session = await this.database.queryOne<StoredSession>(
      'SELECT user_id AS "userId", tenant_id AS "tenantId", expires_at AS "expiresAt" FROM sessions WHERE token_hash = $1', [hash]);
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= Date.now()) {
      await this.database.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      return null;
    }
    return session;
  }

  async renewSession(token: string | undefined): Promise<LoginResult | null> {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    return this.database.transaction(async (tx) => {
      const current = await tx.queryOne<StoredSession>(
        'SELECT user_id AS "userId", tenant_id AS "tenantId", expires_at AS "expiresAt" FROM sessions WHERE token_hash = $1 FOR UPDATE', [hash]);
      if (!current || Date.parse(current.expiresAt) <= Date.now()) {
        await tx.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
        return null;
      }
      await tx.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      return createSession(tx, current.userId, current.tenantId);
    });
  }

  async logout(token: string | undefined): Promise<void> {
    if (token && token.length <= 256) await this.database.execute('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  }

  private async createSession(userId: string, tenantId: string): Promise<LoginResult> {
    return createSession(this.database, userId, tenantId);
  }

  private async issueAccountToken(userId: string, email: string, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): Promise<IssuedAccountToken> {
    const issued = issueToken(userId, email, purpose);
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      await tx.execute('DELETE FROM account_tokens WHERE user_id = $1 AND purpose = $2', [userId, purpose]);
      await insertAccountToken(tx, issued, purpose, now);
    });
    return issued;
  }
}

async function createSession(database: QueryExecutor, userId: string, tenantId: string): Promise<LoginResult> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await database.execute('INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
    [hashToken(token), userId, tenantId, expiresAt, new Date().toISOString()]);
  return { token, expiresAt, userId, tenantId };
}

function issueToken(userId: string, email: string, _purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): IssuedAccountToken {
  return { token: randomBytes(32).toString('base64url'), userId, email, expiresAt: new Date(Date.now() + ACCOUNT_TOKEN_TTL_MS).toISOString() };
}

async function insertAccountToken(database: QueryExecutor, issued: IssuedAccountToken, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET', now: string): Promise<void> {
  await database.execute('INSERT INTO account_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
    [hashToken(issued.token), issued.userId, purpose, issued.expiresAt, now]);
}

async function findAccountToken(database: QueryExecutor, token: string, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): Promise<{ userId: string }> {
  const row = await database.queryOne<{ userId: string; expiresAt: string; usedAt: string | null }>(
    'SELECT user_id AS "userId", expires_at AS "expiresAt", used_at AS "usedAt" FROM account_tokens WHERE token_hash = $1 AND purpose = $2 FOR UPDATE',
    [hashToken(token), purpose]);
  if (!row || row.usedAt || Date.parse(row.expiresAt) <= Date.now()) throw new IdentityError('TOKEN_INVALID');
  return { userId: row.userId };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && ((error as { code?: unknown }).code === '23505' || /unique constraint failed/i.test(String(error)));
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
