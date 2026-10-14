import { createHash, randomUUID } from 'node:crypto';
import {
  canTransition, isApplicationStatus,
  type ApplicationStatus, type CreateApplicationInput, type JobApplication,
} from '../../contracts/src/application.ts';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';

type ApplicationErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'INVALID_TRANSITION' | 'IDEMPOTENCY_CONFLICT';
export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;
  constructor(message: string, code: ApplicationErrorCode) { super(message); this.name = 'ApplicationError'; this.code = code; }
}

/** In-memory mode supports isolated unit tests; API runtime injects persistence for authenticated records. */
export class ApplicationService {
  private readonly applications = new Map<string, JobApplication>();
  private readonly idempotencyKeys = new Map<string, string>();
  private readonly store?: SqliteStore;
  constructor(store?: SqliteStore) { this.store = store; }

  create(input: CreateApplicationInput, idempotencyKey?: string, tenantId?: string): JobApplication {
    const userId = cleanRequired(input.userId, 'userId');
    const jobTitle = cleanRequired(input.jobTitle, 'jobTitle');
    const companyName = cleanRequired(input.companyName, 'companyName');
    if (this.store && tenantId) return this.createPersistent({ userId, jobTitle, companyName }, tenantId, idempotencyKey);
    if (idempotencyKey) {
      const existingId = this.idempotencyKeys.get(`${userId}:${idempotencyKey}`);
      if (existingId) {
        const existing = this.applications.get(existingId);
        if (!existing || existing.jobTitle !== jobTitle || existing.companyName !== companyName) throw new ApplicationError('Idempotency key was already used for a different request.', 'IDEMPOTENCY_CONFLICT');
        return { ...existing };
      }
    }
    const now = new Date().toISOString();
    const application: JobApplication = { id: randomUUID(), userId, jobTitle, companyName, status: 'DRAFT', createdAt: now, updatedAt: now };
    this.applications.set(application.id, application);
    if (idempotencyKey) this.idempotencyKeys.set(`${userId}:${idempotencyKey}`, application.id);
    return { ...application };
  }

  listForUser(userId: string, tenantId?: string): JobApplication[] {
    const cleanUserId = cleanRequired(userId, 'userId');
    if (this.store && tenantId) return (this.store.db.prepare(`SELECT id, user_id AS userId, job_title AS jobTitle, company_name AS companyName,
      status, created_at AS createdAt, updated_at AS updatedAt FROM applications WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC`)
      .all(cleanUserId, tenantId) as JobApplication[]).map((item) => ({ ...item }));
    return [...this.applications.values()].filter((application) => application.userId === cleanUserId).map((application) => ({ ...application }));
  }

  getForUser(id: string, userId: string, tenantId?: string): JobApplication {
    const application = this.find(id, userId, tenantId);
    if (!application) throw new ApplicationError('Application not found.', 'NOT_FOUND');
    return { ...application };
  }

  transition(id: string, userId: string, nextStatus: ApplicationStatus, tenantId?: string): JobApplication {
    if (!isApplicationStatus(nextStatus)) throw new ApplicationError('Unknown application status.', 'VALIDATION');
    const current = this.find(id, userId, tenantId);
    if (!current) throw new ApplicationError('Application not found.', 'NOT_FOUND');
    if (!canTransition(current.status, nextStatus)) throw new ApplicationError(`Transition from ${current.status} to ${nextStatus} is not allowed.`, 'INVALID_TRANSITION');
    const updated = { ...current, status: nextStatus, updatedAt: new Date().toISOString() };
    if (this.store && tenantId) {
      this.store.db.prepare('UPDATE applications SET status = ?, updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?')
        .run(nextStatus, updated.updatedAt, id, userId, tenantId);
    } else this.applications.set(id, updated);
    return { ...updated };
  }

  private createPersistent(input: { userId: string; jobTitle: string; companyName: string }, tenantId: string, idempotencyKey?: string): JobApplication {
    const payloadHash = createHash('sha256').update(JSON.stringify([input.jobTitle, input.companyName])).digest('hex');
    const now = new Date().toISOString();
    this.store!.db.exec('BEGIN IMMEDIATE');
    try {
      if (idempotencyKey) {
        const existing = this.store!.db.prepare(`SELECT a.id, a.user_id AS userId, a.job_title AS jobTitle, a.company_name AS companyName,
          a.status, a.created_at AS createdAt, a.updated_at AS updatedAt, i.payload_hash AS payloadHash
          FROM application_idempotency i JOIN applications a ON a.id = i.application_id
          WHERE i.user_id = ? AND i.tenant_id = ? AND i.idempotency_key = ?`).get(input.userId, tenantId, idempotencyKey) as (JobApplication & { payloadHash: string }) | undefined;
        if (existing) {
          if (existing.payloadHash !== payloadHash) throw new ApplicationError('Idempotency key was already used for a different request.', 'IDEMPOTENCY_CONFLICT');
          const { payloadHash: _payloadHash, ...application } = existing;
          this.store!.db.exec('COMMIT');
          return application;
        }
      }
      const application: JobApplication = { id: randomUUID(), ...input, status: 'DRAFT', createdAt: now, updatedAt: now };
      this.store!.db.prepare(`INSERT INTO applications(id, user_id, tenant_id, job_title, company_name, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(application.id, input.userId, tenantId, input.jobTitle, input.companyName, application.status, now, now);
      if (idempotencyKey) this.store!.db.prepare(`INSERT INTO application_idempotency(user_id, tenant_id, idempotency_key, payload_hash, application_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(input.userId, tenantId, idempotencyKey, payloadHash, application.id, now);
      this.store!.db.exec('COMMIT');
      return { ...application };
    } catch (error) { try { this.store!.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  private find(id: string, userId: string, tenantId?: string): JobApplication | undefined {
    if (this.store && tenantId) {
      return this.store.db.prepare(`SELECT id, user_id AS userId, job_title AS jobTitle, company_name AS companyName,
        status, created_at AS createdAt, updated_at AS updatedAt FROM applications WHERE id = ? AND user_id = ? AND tenant_id = ?`)
        .get(id, userId, tenantId) as JobApplication | undefined;
    }
    const application = this.applications.get(id);
    return application?.userId === userId ? application : undefined;
  }
}

function cleanRequired(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 200) throw new ApplicationError(`${field} must be a non-empty string of at most 200 characters.`, 'VALIDATION');
  return value.trim();
}
