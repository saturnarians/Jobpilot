import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PasswordBusyError, passwordHasherFromEnv, type PasswordHasher } from './password-hash.ts';
import { LEGAL_VERSION } from '../../legal/src/legal.ts';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
/** Renewing never carries a session past this long after the real sign-in. */
const SESSION_MAX_MS = 1000 * 60 * 60 * 24 * 14;
const ACCOUNT_TOKEN_TTL_MS = 1000 * 60 * 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type IdentityErrorCode = 'VALIDATION' | 'AUTH_INVALID' | 'EMAIL_TAKEN' | 'SESSION_INVALID' | 'TOKEN_INVALID' | 'ACCOUNT_SUSPENDED' | 'BUSY';
export type Role = 'USER' | 'ADMIN' | 'SUPERADMIN';
/** Lowest to highest; each role can do everything the ones before it can. */
export const ROLES: readonly Role[] = ['USER', 'ADMIN', 'SUPERADMIN'];
export const roleAtLeast = (role: Role, minimum: Role): boolean => ROLES.indexOf(role) >= ROLES.indexOf(minimum);
export class IdentityError extends Error {
  readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode) { super(code); this.code = code; this.name = 'IdentityError'; }
}

export interface IssuedAccountToken { token: string; userId: string; email: string; expiresAt: string; }
export interface LoginResult { token: string; expiresAt: string; userId: string; tenantId: string; }
export type SignUpOutcome =
  | { kind: 'CREATED'; userId: string; tenantId: string; verification: IssuedAccountToken }
  | { kind: 'PENDING'; verification: IssuedAccountToken }
  | { kind: 'EXISTS'; email: string };
export interface StoredSession { userId: string; tenantId: string; expiresAt: string; role: Role; }

interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  tenantId: string;
  createdAt: string;
  emailVerifiedAt?: string | null;
  suspendedAt?: string | null;
}

/** Authentication persistence is asynchronous and database-agnostic. */
export class AuthService {
  private readonly database: DatabasePort;
  readonly #passwords: PasswordHasher;
  /** One hasher per process by default, so every AuthService shares the same limit on password checks at once. */
  constructor(database: DatabasePort, passwords: PasswordHasher = sharedHasher()) { this.database = database; this.#passwords = passwords; }

  /** True when a password check would be refused right now (HTTP 503 before any other work, see routes/auth.ts). */
  get passwordChecksFull(): boolean { return this.#passwords.full; }

  async #hash(password: string): Promise<string> {
    try { return await this.#passwords.hash(password); } catch (error) { throw error instanceof PasswordBusyError ? new IdentityError('BUSY') : error; }
  }
  async #verify(password: string, stored: string): Promise<boolean> {
    // Accounts that sign in only with Google have no usable hash: still do the same work, so timing tells nothing.
    const usable = isUsablePasswordHash(stored);
    try { return await this.#passwords.verify(password, usable ? stored : DUMMY_PASSWORD_HASH) && usable; }
    catch (error) { throw error instanceof PasswordBusyError ? new IdentityError('BUSY') : error; }
  }

  async register(emailInput: unknown, passwordInput: unknown): Promise<{ userId: string; tenantId: string; verification: IssuedAccountToken }> {
    const email = normalizeEmail(emailInput);
    validatePassword(passwordInput);
    const userId = randomUUID();
    const tenantId = randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await this.#hash(passwordInput);
    const verification = issueToken(userId, email, 'EMAIL_VERIFY');
    try {
      await this.database.transaction(async (tx) => {
        await tx.execute('INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3)', [tenantId, `${email} workspace`, now]);
        // Signing up accepts the current terms and privacy policy (shown on the sign-up page); record which version.
        await tx.execute(`INSERT INTO users (id, email, password_hash, tenant_id, created_at, email_verified_at, terms_version, terms_accepted_at)
          VALUES ($1, $2, $3, $4, $5, NULL, $6, $5)`, [userId, email, passwordHash, tenantId, now, LEGAL_VERSION]);
        await insertAccountToken(tx, verification, 'EMAIL_VERIFY', now);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new IdentityError('EMAIL_TAKEN');
      throw error;
    }
    return { userId, tenantId, verification };
  }

  /**
   * Public sign-up. Unlike `register`, it never reveals whether the email already has an account: the caller
   * gives the same answer for every outcome and emails the inbox instead.
   * - CREATED: a new account; email the verification link.
   * - PENDING: the email already has an unverified account; email it a fresh link. The existing password is
   *   kept, so a second sign-up cannot take over an account someone else started.
   * - EXISTS: the email belongs to a verified account; tell the owner someone tried to sign up.
   * The password is hashed in every case (inside `register`), so timing does not separate the outcomes.
   */
  async signUp(emailInput: unknown, passwordInput: unknown): Promise<SignUpOutcome> {
    try {
      return { kind: 'CREATED', ...await this.register(emailInput, passwordInput) };
    } catch (error) {
      if (!(error instanceof IdentityError) || error.code !== 'EMAIL_TAKEN') throw error;
      const email = normalizeEmail(emailInput);
      const user = await this.database.queryOne<{ id: string; emailVerifiedAt: string | null }>(
        'SELECT id, email_verified_at AS "emailVerifiedAt" FROM users WHERE email = $1', [email]);
      if (!user) throw error; // Deleted between the insert and this read; let the caller retry.
      if (!user.emailVerifiedAt) return { kind: 'PENDING', verification: await this.issueAccountToken(user.id, email, 'EMAIL_VERIFY') };
      return { kind: 'EXISTS', email };
    }
  }

  async login(emailInput: unknown, passwordInput: unknown): Promise<LoginResult> {
    if (typeof emailInput !== 'string' || typeof passwordInput !== 'string') throw new IdentityError('AUTH_INVALID');
    const user = await this.database.queryOne<StoredUser>(`SELECT id, email, password_hash AS "passwordHash", tenant_id AS "tenantId",
      created_at AS "createdAt", email_verified_at AS "emailVerifiedAt", suspended_at AS "suspendedAt" FROM users WHERE email = $1`, [emailInput.trim().toLowerCase()]);
    const passwordOkay = await this.#verify(passwordInput, user ? user.passwordHash : DUMMY_PASSWORD_HASH) && Boolean(user);
    if (!user || !passwordOkay || !user.emailVerifiedAt) throw new IdentityError('AUTH_INVALID');
    // Only reported after the password is proven, so suspension status is not an account-existence oracle.
    if (user.suspendedAt) throw new IdentityError('ACCOUNT_SUSPENDED');
    return this.createSession(user.id, user.tenantId);
  }

  /** Re-checks the signed-in user's password before a destructive action such as account deletion. */
  async confirmPassword(userId: string, tenantId: string, passwordInput: unknown): Promise<boolean> {
    const user = await this.database.queryOne<{ passwordHash: string }>('SELECT password_hash AS "passwordHash" FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId]);
    if (typeof passwordInput !== 'string') return false;
    return await this.#verify(passwordInput, user ? user.passwordHash : DUMMY_PASSWORD_HASH) && Boolean(user);
  }

  /** False for accounts created through Google sign-in that never set a password. */
  async hasPassword(userId: string, tenantId: string): Promise<boolean> {
    const user = await this.database.queryOne<{ passwordHash: string }>('SELECT password_hash AS "passwordHash" FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId]);
    return !!user && isUsablePasswordHash(user.passwordHash);
  }

  /** True when the person behind `token` signed in (password or Google) within `maxAgeMs`; renewals do not count. */
  async signedInWithin(token: string | undefined, maxAgeMs: number): Promise<boolean> {
    if (!token || token.length > 256) return false;
    const row = await this.database.queryOne<{ createdAt: string }>('SELECT COALESCE(authenticated_at, created_at) AS "createdAt" FROM sessions WHERE token_hash = $1', [hashToken(token)]);
    return !!row && Date.now() - Date.parse(row.createdAt) <= maxAgeMs;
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
    // Hashed before the transaction, so a wait for a free password check never holds the database.
    const passwordHash = await this.#hash(passwordInput);
    await this.database.transaction(async (tx) => {
      const row = await findAccountToken(tx, token, 'PASSWORD_RESET');
      await tx.execute('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, row.userId]);
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [row.userId]);
      await tx.execute('UPDATE extension_access_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, row.userId]);
      await tx.execute('UPDATE extension_authorization_codes SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL', [now, row.userId]);
      // A password reset may follow a compromise: MCP tokens and the Telegram chat stop working too (the user connects them again).
      await tx.execute('DELETE FROM telegram_links WHERE user_id = $1', [row.userId]);
      await tx.execute('DELETE FROM telegram_link_codes WHERE user_id = $1', [row.userId]);
      await tx.execute('UPDATE api_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, row.userId]);
      await tx.execute('DELETE FROM account_tokens WHERE user_id = $1', [row.userId]);
    });
  }

  async resolveSession(token: string | undefined): Promise<StoredSession | null> {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    // Joined to users so a suspended account's sessions stop resolving at once, and the role is always current.
    const session = await this.database.queryOne<StoredSession & { suspendedAt: string | null }>(
      `SELECT s.user_id AS "userId", s.tenant_id AS "tenantId", s.expires_at AS "expiresAt", u.role AS "role", u.suspended_at AS "suspendedAt"
       FROM sessions s JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id WHERE s.token_hash = $1`, [hash]);
    if (!session || session.suspendedAt) return null;
    if (Date.parse(session.expiresAt) <= Date.now()) {
      await this.database.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      return null;
    }
    return { userId: session.userId, tenantId: session.tenantId, expiresAt: session.expiresAt, role: session.role };
  }

  /** Keeps an active user signed in. Same token, unlike renewSession, so requests in flight from other tabs keep working. */
  async extendSession(token: string): Promise<string | null> {
    const hash = hashToken(token);
    const now = new Date().toISOString();
    const row = await this.database.queryOne<{ authenticatedAt: string }>(
      'SELECT COALESCE(authenticated_at, created_at) AS "authenticatedAt" FROM sessions WHERE token_hash = $1 AND expires_at > $2', [hash, now]);
    if (!row) return null;
    const expiresAt = sessionExpiry(row.authenticatedAt);
    await this.database.execute('UPDATE sessions SET expires_at = $1 WHERE token_hash = $2', [expiresAt, hash]);
    return expiresAt;
  }

  async renewSession(token: string | undefined): Promise<LoginResult | null> {
    if (!token || token.length > 256) return null;
    const hash = hashToken(token);
    return this.database.transaction(async (tx) => {
      const current = await tx.queryOne<{ userId: string; tenantId: string; expiresAt: string; suspendedAt: string | null; authenticatedAt: string }>(
        `SELECT s.user_id AS "userId", s.tenant_id AS "tenantId", s.expires_at AS "expiresAt", u.suspended_at AS "suspendedAt",
         COALESCE(s.authenticated_at, s.created_at) AS "authenticatedAt"
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 FOR UPDATE`, [hash]);
      if (!current || current.suspendedAt || Date.parse(current.expiresAt) <= Date.now()) {
        await tx.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
        return null;
      }
      await tx.execute('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      return createSession(tx, current.userId, current.tenantId, current.authenticatedAt);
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

function sessionExpiry(authenticatedAt: string): string {
  return new Date(Math.min(Date.now() + SESSION_TTL_MS, Date.parse(authenticatedAt) + SESSION_MAX_MS)).toISOString();
}

/** Issues a JobPilot session. Exported for other sign-in methods (Google); callers must have authenticated the user. */
export async function createSession(database: QueryExecutor, userId: string, tenantId: string, authenticatedAt?: string): Promise<LoginResult> {
  const token = randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  const expiresAt = sessionExpiry(authenticatedAt ?? now);
  await database.execute('INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, created_at, authenticated_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [hashToken(token), userId, tenantId, expiresAt, now, authenticatedAt ?? now]);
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
/**
 * Stored for accounts that sign in only with Google. It has no `salt:hash` shape, so a password check always
 * fails for it, while the NOT NULL column stays honest. Setting a password later goes through password reset.
 */
export const UNUSABLE_PASSWORD_HASH = '!no-password';
function isUsablePasswordHash(stored: string): boolean { return stored !== UNUSABLE_PASSWORD_HASH && stored.includes(':'); }
export function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function requireToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 256) throw new IdentityError('TOKEN_INVALID');
  return value;
}
const DUMMY_PASSWORD_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

let hasher: PasswordHasher | undefined;
function sharedHasher(): PasswordHasher { return hasher ??= passwordHasherFromEnv(); }
