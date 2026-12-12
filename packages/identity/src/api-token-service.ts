/**
 * Personal access tokens for MCP clients and scripts (docs/features/remote-apply.md §MCP).
 *
 * A token is `jp_pat_` + 32 random bytes (base64url), shown once at creation. Only its SHA-256 hash is stored. Each
 * token carries explicit scopes, an expiry (default 90 days, at most a year) and can be revoked; suspended users' tokens
 * stop working at once. Tokens are created and revoked only from a signed-in browser session, never with a token.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export const API_TOKEN_SCOPES = ['jobs:read', 'applications:read', 'applications:write'] as const;
export type ApiTokenScope = typeof API_TOKEN_SCOPES[number];
export const API_TOKEN_PREFIX = 'jp_pat_';
const TOKEN_RE = /^jp_pat_[A-Za-z0-9_-]{43}$/;
const MAX_ACTIVE_TOKENS = 10;
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
/** last_used_at is written at most this often per token, so reads do not turn into writes. */
const TOUCH_EVERY_MS = 5 * 60_000;

export class ApiTokenError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'LIMIT';
  constructor(message: string, code: ApiTokenError['code']) { super(message); this.code = code; this.name = 'ApiTokenError'; }
}

export interface ApiTokenPrincipal { tokenId: string; userId: string; tenantId: string; scopes: ApiTokenScope[] }
export interface ApiTokenSummary { id: string; name: string; scopes: ApiTokenScope[]; createdAt: string; expiresAt: string; lastUsedAt: string | null; revokedAt: string | null }

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export const looksLikeApiToken = (value: string | undefined): value is string => typeof value === 'string' && value.startsWith(API_TOKEN_PREFIX);

export class ApiTokenService {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, options: { now?: () => Date } = {}) { this.database = database; this.now = options.now ?? (() => new Date()); }

  async create(userId: string, tenantId: string, input: { name?: unknown; scopes?: unknown; expiresInDays?: unknown }): Promise<{ token: string; summary: ApiTokenSummary }> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) throw new ApiTokenError('Give the token a name of 1-60 characters (for example "Claude Desktop on my laptop").', 'VALIDATION');
    const scopes = this.validScopes(input.scopes);
    const days = input.expiresInDays === undefined ? DEFAULT_DAYS : input.expiresInDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new ApiTokenError(`expiresInDays must be a whole number from 1 to ${MAX_DAYS}.`, 'VALIDATION');
    const now = this.now();
    const nowIso = now.toISOString();
    const token = API_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const id = randomUUID();
    await this.database.transaction(async (tx) => {
      const active = await tx.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM api_tokens WHERE user_id=$1 AND tenant_id=$2 AND revoked_at IS NULL AND expires_at>$3',
        [userId, tenantId, nowIso]);
      if (Number(active?.count ?? 0) >= MAX_ACTIVE_TOKENS) throw new ApiTokenError(`You can have up to ${MAX_ACTIVE_TOKENS} active tokens. Revoke one first.`, 'LIMIT');
      await tx.execute(`INSERT INTO api_tokens(id,token_hash,user_id,tenant_id,name,scopes_json,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, hash(token), userId, tenantId, name, JSON.stringify(scopes), nowIso, new Date(now.getTime() + days * 24 * 60 * 60_000).toISOString()]);
    });
    const summary = (await this.list(userId, tenantId)).find((item) => item.id === id)!;
    return { token, summary };
  }

  async list(userId: string, tenantId: string): Promise<ApiTokenSummary[]> {
    const rows = await this.database.query<Omit<ApiTokenSummary, 'scopes'> & { scopesJson: string }>(`SELECT id,name,scopes_json AS "scopesJson",created_at AS "createdAt",
      expires_at AS "expiresAt",last_used_at AS "lastUsedAt",revoked_at AS "revokedAt" FROM api_tokens WHERE user_id=$1 AND tenant_id=$2 ORDER BY created_at DESC LIMIT 50`,
      [userId, tenantId]);
    return rows.map(({ scopesJson, ...row }) => ({ ...row, scopes: parseScopes(scopesJson) }));
  }

  async revoke(userId: string, tenantId: string, id: string): Promise<void> {
    const result = await this.database.execute('UPDATE api_tokens SET revoked_at=$1 WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND revoked_at IS NULL',
      [this.now().toISOString(), id, userId, tenantId]);
    if (!result.changes) throw new ApiTokenError('Token not found.', 'NOT_FOUND');
  }

  /** The owner and scopes of a valid token, or null (unknown, malformed, expired, revoked, or the user is suspended). */
  async resolve(token: string | undefined): Promise<ApiTokenPrincipal | null> {
    if (!token || !TOKEN_RE.test(token)) return null;
    const now = this.now();
    const row = await this.database.queryOne<{ id: string; userId: string; tenantId: string; scopesJson: string; expiresAt: string; revokedAt: string | null;
      lastUsedAt: string | null; suspendedAt: string | null }>(`SELECT t.id,t.user_id AS "userId",t.tenant_id AS "tenantId",t.scopes_json AS "scopesJson",
      t.expires_at AS "expiresAt",t.revoked_at AS "revokedAt",t.last_used_at AS "lastUsedAt",u.suspended_at AS "suspendedAt"
      FROM api_tokens t JOIN users u ON u.id=t.user_id AND u.tenant_id=t.tenant_id WHERE t.token_hash=$1`, [hash(token)]);
    if (!row || row.revokedAt || row.suspendedAt || Date.parse(row.expiresAt) <= now.getTime()) return null;
    if (!row.lastUsedAt || now.getTime() - Date.parse(row.lastUsedAt) > TOUCH_EVERY_MS) {
      await this.database.execute('UPDATE api_tokens SET last_used_at=$1 WHERE id=$2', [now.toISOString(), row.id]);
    }
    return { tokenId: row.id, userId: row.userId, tenantId: row.tenantId, scopes: parseScopes(row.scopesJson) };
  }

  /** Revokes every token of a user (password reset, suspension, account deletion). */
  async revokeUserTokens(userId: string, tenantId: string): Promise<void> {
    await this.database.execute('UPDATE api_tokens SET revoked_at=$1 WHERE user_id=$2 AND tenant_id=$3 AND revoked_at IS NULL', [this.now().toISOString(), userId, tenantId]);
  }

  private validScopes(value: unknown): ApiTokenScope[] {
    if (!Array.isArray(value) || !value.length || value.some((scope) => typeof scope !== 'string' || !API_TOKEN_SCOPES.includes(scope as ApiTokenScope))) {
      throw new ApiTokenError(`scopes must list one or more of: ${API_TOKEN_SCOPES.join(', ')}.`, 'VALIDATION');
    }
    return [...new Set(value as ApiTokenScope[])].sort();
  }
}

function parseScopes(json: string): ApiTokenScope[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((scope): scope is ApiTokenScope => API_TOKEN_SCOPES.includes(scope as ApiTokenScope)) : [];
  } catch { return []; }
}
