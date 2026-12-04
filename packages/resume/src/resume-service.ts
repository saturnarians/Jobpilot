/** Tenant-scoped storage for each user's structured resume (JSON Resume). */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { parseResume, type Resume } from './resume.ts';

export interface StoredResume { resume: Resume; version: number; updatedAt: string }
export class ResumeConflictError extends Error {
  readonly currentVersion: number;
  constructor(currentVersion: number) { super('The resume was changed elsewhere. Reload it and try again.'); this.name = 'ResumeConflictError'; this.currentVersion = currentVersion; }
}

export class ResumeService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async get(userId: string, tenantId: string): Promise<StoredResume | null> {
    const row = await this.database.queryOne<{ json: string; version: number; updatedAt: string }>(
      'SELECT resume_json AS json,version,updated_at AS "updatedAt" FROM resume_profiles WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
    return row ? { resume: JSON.parse(row.json) as Resume, version: Number(row.version), updatedAt: row.updatedAt } : null;
  }

  /**
   * Replaces the resume after validation. Pass the version you edited (`expectedVersion`) so a stale tab
   * or device cannot overwrite a newer copy; omit it only when creating the first one.
   */
  async put(userId: string, tenantId: string, input: unknown, expectedVersion?: number): Promise<StoredResume> {
    const resume = parseResume(input);
    const json = JSON.stringify(resume);
    const now = new Date().toISOString();
    return this.database.transaction(async (tx) => {
      const existing = await tx.queryOne<{ version: number }>('SELECT version FROM resume_profiles WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
      if (existing) {
        if (expectedVersion !== undefined && Number(existing.version) !== expectedVersion) throw new ResumeConflictError(Number(existing.version));
        if (expectedVersion === undefined) throw new ResumeConflictError(Number(existing.version));
        await tx.execute('UPDATE resume_profiles SET resume_json=$1,version=version+1,updated_at=$2 WHERE user_id=$3 AND tenant_id=$4', [json, now, userId, tenantId]);
        return { resume, version: Number(existing.version) + 1, updatedAt: now };
      }
      if (expectedVersion !== undefined && expectedVersion !== 0) throw new ResumeConflictError(0);
      await tx.execute('INSERT INTO resume_profiles(user_id,tenant_id,resume_json,version,created_at,updated_at) VALUES($1,$2,$3,1,$4,$4)', [userId, tenantId, json, now]);
      return { resume, version: 1, updatedAt: now };
    });
  }

  async delete(userId: string, tenantId: string): Promise<boolean> {
    return (await this.database.execute('DELETE FROM resume_profiles WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId])).changes > 0;
  }
}
