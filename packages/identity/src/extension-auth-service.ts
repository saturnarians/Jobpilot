import { createHash, randomBytes } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export const EXTENSION_SCOPES = ['instant_apply:intake:create', 'instant_apply:sessions:read', 'instant_apply:fill:read', 'instant_apply:quick_fill'] as const;
export type ExtensionScope = typeof EXTENSION_SCOPES[number];
const CODE_TTL_MS = 60_000;
const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export class ExtensionAuthError extends Error {
  readonly code: 'VALIDATION' | 'AUTH_INVALID' | 'SCOPE_INVALID';
  constructor(code: 'VALIDATION' | 'AUTH_INVALID' | 'SCOPE_INVALID') {
    super(code); this.code = code; this.name = 'ExtensionAuthError';
  }
}
export interface ExtensionAuthorizationRequest { extensionId: unknown; redirectUri: unknown; nonce: unknown; codeChallenge: unknown; scopes: unknown; }
export interface ExtensionExchangeRequest { code: unknown; codeVerifier: unknown; extensionId: unknown; redirectUri: unknown; nonce: unknown; }
export interface ExtensionPrincipal { userId: string; tenantId: string; extensionId: string; scopes: ExtensionScope[]; expiresAt: string; }
export interface IssuedExtensionCredential { accessToken: string; tokenType: 'Bearer'; expiresAt: string; scopes: ExtensionScope[]; }

/** Short-lived, single-use browser-extension authorization; raw credentials never reach persistence. */
export class ExtensionAuthService {
  private readonly database: DatabasePort;
  private readonly allowedExtensionId: string;
  constructor(database: DatabasePort, allowedExtensionId = process.env.JOBPILOT_EXTENSION_ID ?? '') {
    this.database = database; this.allowedExtensionId = allowedExtensionId;
  }

  async issueAuthorizationCode(userId: string, tenantId: string, input: ExtensionAuthorizationRequest): Promise<{ code: string; expiresAt: string; scopes: ExtensionScope[] }> {
    const extensionId = this.validateClient(input.extensionId, input.redirectUri);
    if (!userId || !tenantId || typeof input.nonce !== 'string' || !NONCE_RE.test(input.nonce)
      || typeof input.codeChallenge !== 'string' || !PKCE_CHALLENGE_RE.test(input.codeChallenge)) throw new ExtensionAuthError('VALIDATION');
    const scopes = this.validateScopes(input.scopes);
    const code = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
    await this.database.execute(`INSERT INTO extension_authorization_codes
      (code_hash,user_id,tenant_id,extension_id,redirect_uri,nonce,pkce_challenge,scopes_json,expires_at,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [hashCredential(code),userId,tenantId,extensionId,input.redirectUri as string,input.nonce,input.codeChallenge,JSON.stringify(scopes),expiresAt,now.toISOString()]);
    return { code, expiresAt, scopes };
  }

  async exchange(input: ExtensionExchangeRequest): Promise<IssuedExtensionCredential> {
    const extensionId = this.validateClient(input.extensionId, input.redirectUri);
    if (typeof input.code !== 'string' || !OPAQUE_TOKEN_RE.test(input.code)
      || typeof input.codeVerifier !== 'string' || !PKCE_VERIFIER_RE.test(input.codeVerifier)
      || typeof input.nonce !== 'string' || !NONCE_RE.test(input.nonce)) throw new ExtensionAuthError('AUTH_INVALID');
    const challenge = createHash('sha256').update(input.codeVerifier).digest('base64url');
    const codeHash = hashCredential(input.code);
    const now = new Date();
    const nowIso = now.toISOString();
    const accessToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS).toISOString();
    return this.database.transaction(async (tx) => {
      const row = await tx.queryOne<{
        userId: string; tenantId: string; extensionId: string; redirectUri: string; nonce: string;
        pkceChallenge: string; scopesJson: string; expiresAt: string; consumedAt: string | null;
      }>(`SELECT user_id AS "userId",tenant_id AS "tenantId",extension_id AS "extensionId",
        redirect_uri AS "redirectUri",nonce,pkce_challenge AS "pkceChallenge",scopes_json AS "scopesJson",
        expires_at AS "expiresAt",consumed_at AS "consumedAt"
        FROM extension_authorization_codes WHERE code_hash=$1 FOR UPDATE`,[codeHash]);
      if (!row || row.consumedAt || Date.parse(row.expiresAt) <= now.getTime()
        || row.extensionId !== extensionId || row.redirectUri !== input.redirectUri
        || row.nonce !== input.nonce || row.pkceChallenge !== challenge) throw new ExtensionAuthError('AUTH_INVALID');
      const scopes = this.parseStoredScopes(row.scopesJson);
      const consumed = await tx.execute(`UPDATE extension_authorization_codes SET consumed_at=$1
        WHERE code_hash=$2 AND consumed_at IS NULL AND expires_at>$3`,[nowIso,codeHash,nowIso]);
      if (consumed.changes !== 1) throw new ExtensionAuthError('AUTH_INVALID');
      await tx.execute(`INSERT INTO extension_access_tokens
        (token_hash,user_id,tenant_id,extension_id,scopes_json,expires_at,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [hashCredential(accessToken),row.userId,row.tenantId,extensionId,JSON.stringify(scopes),expiresAt,nowIso]);
      return { accessToken, tokenType: 'Bearer', expiresAt, scopes };
    });
  }

  async resolveAccessToken(token: string | undefined): Promise<ExtensionPrincipal | null> {
    if (!token || !OPAQUE_TOKEN_RE.test(token)) return null;
    const row = await this.database.queryOne<{
      userId: string; tenantId: string; extensionId: string; scopesJson: string; expiresAt: string; revokedAt: string | null;
      suspendedAt: string | null;
    }>(`SELECT t.user_id AS "userId",t.tenant_id AS "tenantId",t.extension_id AS "extensionId",
      t.scopes_json AS "scopesJson",t.expires_at AS "expiresAt",t.revoked_at AS "revokedAt",u.suspended_at AS "suspendedAt"
      FROM extension_access_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1`,[hashCredential(token)]);
    // A suspended account's extension tokens stop working with its sessions.
    if (!row || row.revokedAt || row.suspendedAt || row.extensionId !== this.allowedExtensionId || Date.parse(row.expiresAt) <= Date.now()) return null;
    try { return { userId:row.userId,tenantId:row.tenantId,extensionId:row.extensionId,scopes:this.parseStoredScopes(row.scopesJson),expiresAt:row.expiresAt }; }
    catch { return null; }
  }

  async revokeAccessToken(token: string | undefined): Promise<void> {
    if (token && OPAQUE_TOKEN_RE.test(token)) await this.database.execute(
      'UPDATE extension_access_tokens SET revoked_at=$1 WHERE token_hash=$2 AND revoked_at IS NULL',
      [new Date().toISOString(),hashCredential(token)]);
  }

  async revokeUserCredentials(userId: string, tenantId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      await tx.execute('UPDATE extension_access_tokens SET revoked_at=$1 WHERE user_id=$2 AND tenant_id=$3 AND revoked_at IS NULL',[now,userId,tenantId]);
      await tx.execute('UPDATE extension_authorization_codes SET consumed_at=$1 WHERE user_id=$2 AND tenant_id=$3 AND consumed_at IS NULL',[now,userId,tenantId]);
    });
  }

  private validateClient(extensionIdInput: unknown, redirectUriInput: unknown): string {
    if (typeof extensionIdInput !== 'string' || !EXTENSION_ID_RE.test(extensionIdInput)
      || !this.allowedExtensionId || extensionIdInput !== this.allowedExtensionId
      || typeof redirectUriInput !== 'string' || redirectUriInput !== `https://${extensionIdInput}.chromiumapp.org/`) throw new ExtensionAuthError('AUTH_INVALID');
    return extensionIdInput;
  }
  private validateScopes(value: unknown): ExtensionScope[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > EXTENSION_SCOPES.length
      || value.some((scope) => typeof scope !== 'string' || !EXTENSION_SCOPES.includes(scope as ExtensionScope))
      || new Set(value).size !== value.length) throw new ExtensionAuthError('SCOPE_INVALID');
    return [...value] as ExtensionScope[];
  }
  private parseStoredScopes(value: string): ExtensionScope[] { return this.validateScopes(JSON.parse(value) as unknown); }
}
function hashCredential(value: string): string { return createHash('sha256').update(value).digest('hex'); }
