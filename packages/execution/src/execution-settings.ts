import { randomUUID } from 'node:crypto';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';

export const executionModes = ['MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'] as const;
export type ExecutionMode = (typeof executionModes)[number];
export const consentScopes = ['DRAFT', 'AUTOFILL', 'SUBMIT'] as const;
export type ConsentScope = (typeof consentScopes)[number];

export class ExecutionSettingsError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND';

  constructor(message: string, code: 'VALIDATION' | 'NOT_FOUND') {
    super(message);
    this.name = 'ExecutionSettingsError';
    this.code = code;
  }
}

export class ExecutionSettingsService {
  private readonly store: SqliteStore;

  constructor(store: SqliteStore) { this.store = store; }

  getPreference(userId: string, tenantId: string) {
    const row = this.store.db.prepare(`SELECT mode, updated_at AS updatedAt FROM execution_preferences WHERE user_id=? AND tenant_id=?`).get(userId, tenantId) as { mode: ExecutionMode; updatedAt: string } | undefined;
    return row ?? { mode: 'APPROVAL_REQUIRED' as const, updatedAt: null };
  }

  updatePreference(userId: string, tenantId: string, modeInput: unknown) {
    if (typeof modeInput !== 'string' || !executionModes.includes(modeInput as ExecutionMode)) throw new ExecutionSettingsError('mode must be MANUAL, APPROVAL_REQUIRED, or AUTONOMOUS.', 'VALIDATION');
    const mode = modeInput as ExecutionMode;
    const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO execution_preferences(id,user_id,tenant_id,mode,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,tenant_id) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at`)
      .run(randomUUID(), userId, tenantId, mode, now, now);
    return this.getPreference(userId, tenantId);
  }

  grantConsent(userId: string, tenantId: string, input: { scope?: unknown; target?: unknown; expiresAt?: unknown; policyVersion?: unknown }) {
    if (typeof input.scope !== 'string' || !consentScopes.includes(input.scope as ConsentScope)) throw new ExecutionSettingsError('scope must be DRAFT, AUTOFILL, or SUBMIT.', 'VALIDATION');
    const scope = input.scope as ConsentScope;
    const target = input.target === undefined ? null : input.target;
    if (target !== null && (typeof target !== 'string' || !target.trim() || target.length > 120)) throw new ExecutionSettingsError('target must be 1-120 characters when provided.', 'VALIDATION');
    const expiresAt = input.expiresAt === undefined ? new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString() : input.expiresAt;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() || Date.parse(expiresAt) > Date.now() + 365 * 24 * 60 * 60_000) throw new ExecutionSettingsError('expiresAt must be a future ISO date within one year.', 'VALIDATION');
    const policyVersion = input.policyVersion === undefined ? 'v1' : input.policyVersion;
    if (typeof policyVersion !== 'string' || !/^[a-zA-Z0-9._-]{1,40}$/.test(policyVersion)) throw new ExecutionSettingsError('policyVersion is invalid.', 'VALIDATION');
    const id = randomUUID();
    const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO execution_consents(id,user_id,tenant_id,scope,target,policy_version,granted_at,expires_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id,userId,tenantId,scope,target,policyVersion,now,new Date(expiresAt).toISOString(),now);
    return this.getConsent(userId, tenantId, id);
  }

  listConsents(userId: string, tenantId: string) {
    return this.store.db.prepare(`SELECT id,scope,target,policy_version AS policyVersion,granted_at AS grantedAt,expires_at AS expiresAt,revoked_at AS revokedAt
      FROM execution_consents WHERE user_id=? AND tenant_id=? ORDER BY granted_at DESC`).all(userId, tenantId);
  }

  revokeConsent(userId: string, tenantId: string, id: string) {
    const result = this.store.db.prepare(`UPDATE execution_consents SET revoked_at=? WHERE id=? AND user_id=? AND tenant_id=? AND revoked_at IS NULL`)
      .run(new Date().toISOString(), id, userId, tenantId);
    if (!result.changes) throw new ExecutionSettingsError('Consent not found or already revoked.', 'NOT_FOUND');
    return this.getConsent(userId, tenantId, id);
  }

  private getConsent(userId: string, tenantId: string, id: string) {
    return this.store.db.prepare(`SELECT id,scope,target,policy_version AS policyVersion,granted_at AS grantedAt,expires_at AS expiresAt,revoked_at AS revokedAt
      FROM execution_consents WHERE id=? AND user_id=? AND tenant_id=?`).get(id,userId,tenantId);
  }
}
