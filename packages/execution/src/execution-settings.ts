import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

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

export interface ExecutionConsent {
  id: string;
  scope: ConsentScope;
  target: string | null;
  policyVersion: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

interface ExecutionPreference {
  mode: ExecutionMode;
  updatedAt: string | null;
}

/** Tenant-scoped execution preferences and consent, backed by the async persistence port. */
export class ExecutionSettingsService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async getPreference(userId: string, tenantId: string): Promise<ExecutionPreference> {
    const row = await this.database.queryOne<ExecutionPreference>(
      'SELECT mode, updated_at AS "updatedAt" FROM execution_preferences WHERE user_id=$1 AND tenant_id=$2',
      [userId, tenantId],
    );
    return row ?? { mode: 'APPROVAL_REQUIRED', updatedAt: null };
  }

  async updatePreference(userId: string, tenantId: string, modeInput: unknown): Promise<ExecutionPreference> {
    if (typeof modeInput !== 'string' || !executionModes.includes(modeInput as ExecutionMode)) {
      throw new ExecutionSettingsError('mode must be MANUAL, APPROVAL_REQUIRED, or AUTONOMOUS.', 'VALIDATION');
    }
    const now = new Date().toISOString();
    await this.database.execute(`INSERT INTO execution_preferences(id,user_id,tenant_id,mode,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(user_id,tenant_id) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at`,
      [randomUUID(), userId, tenantId, modeInput, now, now]);
    return this.getPreference(userId, tenantId);
  }

  async grantConsent(userId: string, tenantId: string, input: { scope?: unknown; target?: unknown; expiresAt?: unknown; policyVersion?: unknown }): Promise<ExecutionConsent> {
    if (typeof input.scope !== 'string' || !consentScopes.includes(input.scope as ConsentScope)) {
      throw new ExecutionSettingsError('scope must be DRAFT, AUTOFILL, or SUBMIT.', 'VALIDATION');
    }
    const target = input.target === undefined ? null : input.target;
    if (target !== null && (typeof target !== 'string' || !target.trim() || target.length > 120)) {
      throw new ExecutionSettingsError('target must be 1-120 characters when provided.', 'VALIDATION');
    }
    const expiresAt = input.expiresAt === undefined ? new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString() : input.expiresAt;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() || Date.parse(expiresAt) > Date.now() + 365 * 24 * 60 * 60_000) {
      throw new ExecutionSettingsError('expiresAt must be a future ISO date within one year.', 'VALIDATION');
    }
    const policyVersion = input.policyVersion === undefined ? 'v1' : input.policyVersion;
    if (typeof policyVersion !== 'string' || !/^[a-zA-Z0-9._-]{1,40}$/.test(policyVersion)) {
      throw new ExecutionSettingsError('policyVersion is invalid.', 'VALIDATION');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.database.execute(`INSERT INTO execution_consents(id,user_id,tenant_id,scope,target,policy_version,granted_at,expires_at,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id,userId,tenantId,input.scope,target,policyVersion,now,new Date(expiresAt).toISOString(),now]);
    const consent = await this.getConsent(userId, tenantId, id);
    if (!consent) throw new Error('Execution consent insert completed without a readable row.');
    return consent;
  }

  async listConsents(userId: string, tenantId: string): Promise<ExecutionConsent[]> {
    return this.database.query<ExecutionConsent>(`SELECT id,scope,target,policy_version AS "policyVersion",granted_at AS "grantedAt",
      expires_at AS "expiresAt",revoked_at AS "revokedAt"
      FROM execution_consents WHERE user_id=$1 AND tenant_id=$2 ORDER BY granted_at DESC`, [userId, tenantId]);
  }

  async revokeConsent(userId: string, tenantId: string, id: string): Promise<ExecutionConsent> {
    return this.database.transaction(async (tx) => {
      const result = await tx.execute(`UPDATE execution_consents SET revoked_at=$1
        WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND revoked_at IS NULL`,
        [new Date().toISOString(), id, userId, tenantId]);
      if (!result.changes) throw new ExecutionSettingsError('Consent not found or already revoked.', 'NOT_FOUND');
      const row = await tx.queryOne<ExecutionConsent>(`SELECT id,scope,target,policy_version AS "policyVersion",granted_at AS "grantedAt",
        expires_at AS "expiresAt",revoked_at AS "revokedAt"
        FROM execution_consents WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [id,userId,tenantId]);
      if (!row) throw new Error('Execution consent disappeared during revocation.');
      return row;
    });
  }

  private getConsent(userId: string, tenantId: string, id: string): Promise<ExecutionConsent | undefined> {
    return this.database.queryOne<ExecutionConsent>(`SELECT id,scope,target,policy_version AS "policyVersion",granted_at AS "grantedAt",
      expires_at AS "expiresAt",revoked_at AS "revokedAt"
      FROM execution_consents WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [id,userId,tenantId]);
  }
}
