import { createHash, randomUUID } from 'node:crypto';
import {
  canTransition, isApplicationStatus,
  type ApplicationStatus, type CreateApplicationInput, type JobApplication,
} from '../../contracts/src/application.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

type ApplicationErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'INVALID_TRANSITION' | 'IDEMPOTENCY_CONFLICT';
export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;
  constructor(message: string, code: ApplicationErrorCode) { super(message); this.name = 'ApplicationError'; this.code = code; }
}

/** Tenant-scoped application persistence; all I/O is asynchronous for PostgreSQL compatibility. */
export class ApplicationService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async create(input: CreateApplicationInput, idempotencyKey?: string, tenantId?: string): Promise<JobApplication> {
    const userId = cleanRequired(input.userId, 'userId');
    const jobTitle = cleanRequired(input.jobTitle, 'jobTitle');
    const companyName = cleanRequired(input.companyName, 'companyName');
    if (!tenantId) throw new ApplicationError('An authenticated tenant is required.', 'VALIDATION');

    const payloadHash = createHash('sha256').update(JSON.stringify([jobTitle, companyName])).digest('hex');
    const now = new Date().toISOString();
    return this.database.transaction(async (tx) => {
      if (idempotencyKey) {
        const existing = await tx.queryOne<JobApplication & { payloadHash: string }>(`SELECT a.id, a.user_id AS "userId", a.job_title AS "jobTitle",
          a.company_name AS "companyName", a.status, a.created_at AS "createdAt", a.updated_at AS "updatedAt",
          i.payload_hash AS "payloadHash"
          FROM application_idempotency i JOIN applications a ON a.id = i.application_id
          WHERE i.user_id = $1 AND i.tenant_id = $2 AND i.idempotency_key = $3`,
          [userId, tenantId, idempotencyKey]);
        if (existing) {
          if (existing.payloadHash !== payloadHash) throw new ApplicationError('Idempotency key was already used for a different request.', 'IDEMPOTENCY_CONFLICT');
          const { payloadHash: _payloadHash, ...application } = existing;
          return application;
        }
      }

      const application: JobApplication = {
        id: randomUUID(), userId, jobTitle, companyName, status: 'DRAFT', createdAt: now, updatedAt: now,
      };
      await tx.execute(`INSERT INTO applications(id, user_id, tenant_id, job_title, company_name, status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [application.id, userId, tenantId, jobTitle, companyName, application.status, now, now]);
      if (idempotencyKey) {
        await tx.execute(`INSERT INTO application_idempotency(user_id, tenant_id, idempotency_key, payload_hash, application_id, created_at)
          VALUES ($1, $2, $3, $4, $5, $6)`, [userId, tenantId, idempotencyKey, payloadHash, application.id, now]);
      }
      return application;
    });
  }

  async listForUser(userId: string, tenantId: string): Promise<JobApplication[]> {
    const cleanUserId = cleanRequired(userId, 'userId');
    return this.database.query<JobApplication>(`SELECT id, user_id AS "userId", job_title AS "jobTitle", company_name AS "companyName",
      status, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM applications WHERE user_id = $1 AND tenant_id = $2 ORDER BY created_at DESC`, [cleanUserId, tenantId]);
  }

  async getForUser(id: string, userId: string, tenantId: string): Promise<JobApplication> {
    const application = await this.find(id, userId, tenantId);
    if (!application) throw new ApplicationError('Application not found.', 'NOT_FOUND');
    return application;
  }

  /**
   * A person records what happened outside JobPilot: "I applied" or "it failed". This is a deliberate override,
   * not a workflow transition. It is how a SUBMISSION_UNKNOWN application gets settled after the person checks
   * their email. Updates the newest matching application (same job title and company, or the given id), or
   * creates one.
   */
  async recordOutcome(userId: string, tenantId: string, target: { applicationId?: string; jobTitle?: string; companyName?: string },
    outcome: 'SUBMITTED' | 'FAILED'): Promise<{ application: JobApplication; created: boolean }> {
    const now = new Date().toISOString();
    const columns = `id, user_id AS "userId", job_title AS "jobTitle", company_name AS "companyName", status, created_at AS "createdAt", updated_at AS "updatedAt"`;
    return this.database.transaction(async (tx) => {
      const existing = target.applicationId
        ? await tx.queryOne<JobApplication>(`SELECT ${columns} FROM applications WHERE id = $1 AND user_id = $2 AND tenant_id = $3`, [target.applicationId, userId, tenantId])
        : await tx.queryOne<JobApplication>(`SELECT ${columns} FROM applications WHERE user_id = $1 AND tenant_id = $2 AND status <> 'CANCELLED'
            AND lower(job_title) = lower($3) AND lower(company_name) = lower($4) ORDER BY updated_at DESC LIMIT 1`,
            [userId, tenantId, cleanRequired(target.jobTitle, 'jobTitle'), cleanRequired(target.companyName, 'companyName')]);
      if (target.applicationId && !existing) throw new ApplicationError('Application not found.', 'NOT_FOUND');
      if (existing) {
        await tx.execute('UPDATE applications SET status = $1, updated_at = $2 WHERE id = $3 AND user_id = $4 AND tenant_id = $5',
          [outcome, now, existing.id, userId, tenantId]);
        return { application: { ...existing, status: outcome, updatedAt: now }, created: false };
      }
      const application: JobApplication = { id: randomUUID(), userId, jobTitle: cleanRequired(target.jobTitle, 'jobTitle'),
        companyName: cleanRequired(target.companyName, 'companyName'), status: outcome, createdAt: now, updatedAt: now };
      await tx.execute('INSERT INTO applications (id, user_id, tenant_id, job_title, company_name, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)',
        [application.id, userId, tenantId, application.jobTitle, application.companyName, outcome, now]);
      return { application, created: true };
    });
  }

  async transition(id: string, userId: string, nextStatus: ApplicationStatus, tenantId: string): Promise<JobApplication> {
    if (!isApplicationStatus(nextStatus)) throw new ApplicationError('Unknown application status.', 'VALIDATION');
    return this.database.transaction(async (tx) => {
      const current = await tx.queryOne<JobApplication>(`SELECT id, user_id AS "userId", job_title AS "jobTitle", company_name AS "companyName",
        status, created_at AS "createdAt", updated_at AS "updatedAt"
        FROM applications WHERE id = $1 AND user_id = $2 AND tenant_id = $3 FOR UPDATE`, [id, userId, tenantId]);
      if (!current) throw new ApplicationError('Application not found.', 'NOT_FOUND');
      if (!canTransition(current.status, nextStatus)) {
        throw new ApplicationError(`Transition from ${current.status} to ${nextStatus} is not allowed.`, 'INVALID_TRANSITION');
      }
      const updatedAt = new Date().toISOString();
      await tx.execute('UPDATE applications SET status = $1, updated_at = $2 WHERE id = $3 AND user_id = $4 AND tenant_id = $5',
        [nextStatus, updatedAt, id, userId, tenantId]);
      return { ...current, status: nextStatus, updatedAt };
    });
  }

  private find(id: string, userId: string, tenantId: string): Promise<JobApplication | undefined> {
    return this.database.queryOne<JobApplication>(`SELECT id, user_id AS "userId", job_title AS "jobTitle", company_name AS "companyName",
      status, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM applications WHERE id = $1 AND user_id = $2 AND tenant_id = $3`, [id, userId, tenantId]);
  }
}

function cleanRequired(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 200) throw new ApplicationError(`${field} must be a non-empty string of at most 200 characters.`, 'VALIDATION');
  return value.trim();
}
