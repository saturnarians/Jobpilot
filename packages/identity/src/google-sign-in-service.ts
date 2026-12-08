/**
 * Google sign-in: OpenID Connect authorization-code flow with PKCE, state and nonce
 * (docs/features/google-sign-in.md).
 *
 * Account matching, in order:
 *  1. A known Google subject signs in to the account it is linked to.
 *  2. Otherwise Google must report the email as verified. A JobPilot account with that email is linked.
 *     If that account's own email was never verified, someone else may have registered it first to hijack
 *     it later ("pre-account takeover"), so its password is cleared and its sessions are revoked on link.
 *  3. Otherwise a new account is created, already email-verified, with no password.
 */
import { LEGAL_VERSION } from '../../legal/src/legal.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { IdentityError, UNUSABLE_PASSWORD_HASH, createSession, type LoginResult } from './auth-service.ts';
import type { OidcProviderPort } from './oidc-provider.ts';

const LOGIN_STATE_TTL_MS = 10 * 60_000;

export type GoogleSignInErrorCode = 'STATE_INVALID' | 'EMAIL_UNVERIFIED' | 'PROVIDER_REJECTED';
export class GoogleSignInError extends Error {
  readonly code: GoogleSignInErrorCode;
  constructor(code: GoogleSignInErrorCode) { super(code); this.code = code; this.name = 'GoogleSignInError'; }
}

export interface StartedSignIn { authorizationUrl: URL; state: string; expiresAt: string; }
export interface FinishedSignIn extends LoginResult { returnTo: string; created: boolean; linked: boolean; }

export class GoogleSignInService {
  private readonly database: DatabasePort;
  private readonly provider: OidcProviderPort;

  constructor(database: DatabasePort, provider: OidcProviderPort) {
    this.database = database;
    this.provider = provider;
  }

  /** `returnTo` must already be validated by the caller (a same-site path). */
  async start(returnTo: string): Promise<StartedSignIn> {
    const state = randomToken();
    const nonce = randomToken();
    const codeVerifier = randomToken(); // 43 characters, the RFC 7636 minimum.
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const now = Date.now();
    const expiresAt = new Date(now + LOGIN_STATE_TTL_MS).toISOString();
    await this.database.execute(`INSERT INTO oauth_login_states (state_hash, provider, code_verifier, nonce, return_to, expires_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [hashToken(state), this.provider.name, codeVerifier, nonce, returnTo, expiresAt, new Date(now).toISOString()]);
    const authorizationUrl = await this.provider.authorizationUrl({ state, nonce, codeChallenge });
    return { authorizationUrl, state, expiresAt };
  }

  /**
   * `callbackQuery` is the provider's raw query string. `browserState` is the state cookie set by `start`
   * in this browser: requiring it to match stops login CSRF (an attacker's callback URL signing a victim
   * in to the attacker's account).
   */
  async finish(callbackQuery: string, browserState: string | undefined): Promise<FinishedSignIn> {
    const params = new URLSearchParams(callbackQuery);
    const state = params.get('state');
    if (!state || !browserState || !safeEqual(state, browserState)) throw new GoogleSignInError('STATE_INVALID');
    // Single use: the row is deleted before the code exchange, so a replayed callback finds nothing.
    const stored = await this.database.transaction(async (tx) => {
      const row = await tx.queryOne<{ codeVerifier: string; nonce: string; returnTo: string; expiresAt: string; provider: string }>(
        `SELECT code_verifier AS "codeVerifier", nonce, return_to AS "returnTo", expires_at AS "expiresAt", provider
         FROM oauth_login_states WHERE state_hash = $1 FOR UPDATE`, [hashToken(state)]);
      if (row) await tx.execute('DELETE FROM oauth_login_states WHERE state_hash = $1', [hashToken(state)]);
      return row;
    });
    if (!stored || stored.provider !== this.provider.name || Date.parse(stored.expiresAt) <= Date.now()) throw new GoogleSignInError('STATE_INVALID');
    if (params.has('error')) throw new GoogleSignInError('PROVIDER_REJECTED'); // e.g. the user pressed Cancel.

    let claims;
    try {
      claims = await this.provider.exchange(callbackQuery, { state, nonce: stored.nonce, codeVerifier: stored.codeVerifier });
    } catch {
      // Library messages can echo provider responses; only the code leaves this function.
      throw new GoogleSignInError('PROVIDER_REJECTED');
    }
    const email = claims.email.trim().toLowerCase();
    const now = new Date().toISOString();

    const outcome = await this.database.transaction(async (tx) => {
      const known = await tx.queryOne<{ userId: string; tenantId: string; suspendedAt: string | null }>(
        `SELECT u.id AS "userId", u.tenant_id AS "tenantId", u.suspended_at AS "suspendedAt"
         FROM oauth_identities o JOIN users u ON u.id = o.user_id WHERE o.provider = $1 AND o.subject = $2`, [this.provider.name, claims.subject]);
      if (known) {
        if (known.suspendedAt) throw new IdentityError('ACCOUNT_SUSPENDED');
        await tx.execute('UPDATE oauth_identities SET last_login_at = $1, email = $2 WHERE provider = $3 AND subject = $4', [now, email, this.provider.name, claims.subject]);
        return { userId: known.userId, tenantId: known.tenantId, created: false, linked: false };
      }
      if (!claims.emailVerified) throw new GoogleSignInError('EMAIL_UNVERIFIED');

      const existing = await tx.queryOne<{ id: string; tenantId: string; emailVerifiedAt: string | null; suspendedAt: string | null }>(
        `SELECT id, tenant_id AS "tenantId", email_verified_at AS "emailVerifiedAt", suspended_at AS "suspendedAt" FROM users WHERE email = $1`, [email]);
      if (existing) {
        if (existing.suspendedAt) throw new IdentityError('ACCOUNT_SUSPENDED');
        // One Google account per JobPilot account: a second, different Google subject for the same user is refused.
        const other = await tx.queryOne('SELECT 1 AS present FROM oauth_identities WHERE user_id = $1 AND provider = $2', [existing.id, this.provider.name]);
        if (other) throw new GoogleSignInError('PROVIDER_REJECTED');
        if (!existing.emailVerifiedAt) {
          // Pre-account-takeover defence: whoever registered this unverified account never proved the inbox.
          await tx.execute('UPDATE users SET password_hash = $1, email_verified_at = $2 WHERE id = $3', [UNUSABLE_PASSWORD_HASH, now, existing.id]);
          await tx.execute('DELETE FROM sessions WHERE user_id = $1', [existing.id]);
          await tx.execute('UPDATE extension_access_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, existing.id]);
          await tx.execute('DELETE FROM account_tokens WHERE user_id = $1', [existing.id]);
        }
        await insertIdentity(tx, this.provider.name, claims.subject, existing.id, email, now);
        return { userId: existing.id, tenantId: existing.tenantId, created: false, linked: true };
      }

      const userId = randomUUID();
      const tenantId = randomUUID();
      await tx.execute('INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3)', [tenantId, `${email} workspace`, now]);
      // Continuing with Google creates the account and accepts the current terms (shown next to the button).
      await tx.execute(`INSERT INTO users (id, email, password_hash, tenant_id, created_at, email_verified_at, terms_version, terms_accepted_at)
        VALUES ($1, $2, $3, $4, $5, $5, $6, $5)`, [userId, email, UNUSABLE_PASSWORD_HASH, tenantId, now, LEGAL_VERSION]);
      await insertIdentity(tx, this.provider.name, claims.subject, userId, email, now);
      return { userId, tenantId, created: true, linked: false };
    });

    const session = await createSession(this.database, outcome.userId, outcome.tenantId);
    return { ...session, returnTo: stored.returnTo, created: outcome.created, linked: outcome.linked };
  }
}

async function insertIdentity(tx: Pick<DatabasePort, 'execute'>, provider: string, subject: string, userId: string, email: string, now: string): Promise<void> {
  await tx.execute('INSERT INTO oauth_identities (provider, subject, user_id, email, created_at, last_login_at) VALUES ($1, $2, $3, $4, $5, $5)',
    [provider, subject, userId, email, now]);
}
function randomToken(): string { return randomBytes(32).toString('base64url'); }
function hashToken(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
