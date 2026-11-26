import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';
import { extractJobPosting, extractJobPostingFromSnapshot, type JobExtractionResult, type JobPageSnapshot, type NormalizedJobPosting } from '../../extraction/src/job-posting-extractor.ts';
import { validateJobUrl } from '../../extraction/src/public-job-fetch.ts';

export type InstantApplyStatus = 'PENDING' | 'PROCESSING' | 'EXTRACTED' | 'FAILED' | 'CANCELLED';

export interface InstantApplySession {
  id: string;
  sourceUrl: string;
  sourceHost: string;
  status: InstantApplyStatus;
  job: NormalizedJobPosting | null;
  contentHash: string | null;
  extractionMethod: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export class InstantApplyError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT';

  constructor(message: string, code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT') {
    super(message);
    this.code = code;
    this.name = 'InstantApplyError';
  }
}

type Dependencies = {
  validateUrl?: (value: string) => Promise<URL>;
  extract?: (value: string) => Promise<JobExtractionResult>;
  extractSnapshot?: (snapshot: JobPageSnapshot, sourceUrl: string) => Promise<JobExtractionResult> | JobExtractionResult;
};

export class InstantApplyService {
  private readonly store: SqliteStore;
  private readonly validateUrl: (value: string) => Promise<URL>;
  private readonly extract: (value: string) => Promise<JobExtractionResult>;
  private readonly extractSnapshot: (snapshot: JobPageSnapshot, sourceUrl: string) => Promise<JobExtractionResult> | JobExtractionResult;
  private processing = false;

  constructor(store: SqliteStore, dependencies: Dependencies = {}) {
    this.store = store;
    this.validateUrl = dependencies.validateUrl ?? validateJobUrl;
    this.extract = dependencies.extract ?? extractJobPosting;
    this.extractSnapshot = dependencies.extractSnapshot ?? extractJobPostingFromSnapshot;
  }

  async createIntake(userId: string, tenantId: string, sourceUrl: string, idempotencyKey: string, policyVersion: string, snapshotInput?: unknown): Promise<{ session: InstantApplySession; created: boolean }> {
    if (!userId || !tenantId) throw new InstantApplyError('An authenticated tenant is required.', 'VALIDATION');
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128 || /[\r\n]/.test(idempotencyKey)) {
      throw new InstantApplyError('A valid Idempotency-Key header is required.', 'VALIDATION');
    }
    if (policyVersion !== '1') throw new InstantApplyError('A current job-page processing consent is required.', 'VALIDATION');
    let url: URL;
    try { url = await this.validateUrl(sourceUrl); }
    catch (error) {
      if (error instanceof InstantApplyError) throw error;
      throw new InstantApplyError('The job URL is invalid, unavailable, or points to a restricted network address.', 'VALIDATION');
    }
    const canonicalUrl = url.toString();
    const snapshot = snapshotInput === undefined ? null : validateSnapshot(snapshotInput);
    const payloadHash = createHash('sha256').update(JSON.stringify({ sourceUrl: canonicalUrl, snapshot, processJobPage: true, policyVersion })).digest('hex');
    const existing = this.store.db.prepare(`SELECT s.id, i.payload_hash AS payloadHash
      FROM instant_apply_idempotency i JOIN instant_apply_sessions s ON s.id=i.session_id
      WHERE i.user_id=? AND i.tenant_id=? AND i.idempotency_key=?`).get(userId, tenantId, idempotencyKey) as { id: string; payloadHash: string } | undefined;
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new InstantApplyError('This idempotency key was already used with a different job URL.', 'CONFLICT');
      const session = this.getSession(existing.id, userId, tenantId);
      if (!session) throw new InstantApplyError('Intake session not found.', 'NOT_FOUND');
      return { session, created: false };
    }

    const id = randomUUID();
    const outboxId = randomUUID();
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      // Recheck under the write lock to make concurrent duplicate requests deterministic.
      const raced = this.store.db.prepare(`SELECT s.id, i.payload_hash AS payloadHash
        FROM instant_apply_idempotency i JOIN instant_apply_sessions s ON s.id=i.session_id
        WHERE i.user_id=? AND i.tenant_id=? AND i.idempotency_key=?`).get(userId, tenantId, idempotencyKey) as { id: string; payloadHash: string } | undefined;
      if (raced) {
        this.store.db.exec('ROLLBACK');
        if (raced.payloadHash !== payloadHash) throw new InstantApplyError('This idempotency key was already used with a different job URL.', 'CONFLICT');
        const session = this.getSession(raced.id, userId, tenantId);
        if (!session) throw new InstantApplyError('Intake session not found.', 'NOT_FOUND');
        return { session, created: false };
      }
      this.store.db.prepare(`INSERT INTO instant_apply_sessions
        (id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'PENDING',?,?)`).run(id, userId, tenantId, canonicalUrl, url.hostname, policyVersion, now, now, now);
      this.store.db.prepare(`INSERT INTO instant_apply_idempotency
        (user_id,tenant_id,idempotency_key,payload_hash,session_id,created_at)
        VALUES(?,?,?,?,?,?)`).run(userId, tenantId, idempotencyKey, payloadHash, id, now);
      if (snapshot) {
        this.store.db.prepare(`INSERT INTO instant_apply_snapshots(session_id,snapshot_json,created_at)
          VALUES(?,?,?)`).run(id, JSON.stringify(snapshot), now);
      }
      this.store.db.prepare(`INSERT INTO instant_apply_outbox
        (id,session_id,status,attempts,available_at,created_at,updated_at)
        VALUES(?,?,'PENDING',0,?,?,?)`).run(outboxId, id, now, now, now);
      this.store.db.exec('COMMIT');
    } catch (error) {
      try { this.store.db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
      throw error;
    }
    const session = this.getSession(id, userId, tenantId);
    if (!session) throw new InstantApplyError('Could not create intake session.', 'CONFLICT');
    return { session, created: true };
  }

  getSession(id: string, userId: string, tenantId: string): InstantApplySession | null {
    const row = this.store.db.prepare(`SELECT id,source_url AS sourceUrl,source_host AS sourceHost,status,
      job_json AS jobJson,content_hash AS contentHash,extraction_method AS extractionMethod,
      error_code AS errorCode,error_message AS errorMessage,created_at AS createdAt,
      updated_at AS updatedAt,completed_at AS completedAt
      FROM instant_apply_sessions WHERE id=? AND user_id=? AND tenant_id=?`).get(id, userId, tenantId) as any;
    if (!row) return null;
    return { ...row, job: row.jobJson ? JSON.parse(row.jobJson) as NormalizedJobPosting : null, jobJson: undefined };
  }

  cancelSession(id: string, userId: string, tenantId: string): InstantApplySession {
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.store.db.prepare(`UPDATE instant_apply_sessions SET status='CANCELLED',updated_at=?,completed_at=?
        WHERE id=? AND user_id=? AND tenant_id=? AND status IN ('PENDING','PROCESSING')`).run(now, now, id, userId, tenantId);
      if (result.changes) {
        this.store.db.prepare(`UPDATE instant_apply_outbox SET status='CANCELLED',lease_until=NULL,updated_at=?
          WHERE session_id=? AND status IN ('PENDING','PROCESSING')`).run(now, id);
        this.store.db.prepare('DELETE FROM instant_apply_snapshots WHERE session_id=?').run(id);
      }
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
    const session = this.getSession(id, userId, tenantId);
    if (!session) throw new InstantApplyError('Intake session not found.', 'NOT_FOUND');
    if (session.status !== 'CANCELLED') throw new InstantApplyError('Only pending or processing sessions can be cancelled.', 'CONFLICT');
    return session;
  }

  retrySession(id: string, userId: string, tenantId: string): InstantApplySession {
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.store.db.prepare(`UPDATE instant_apply_sessions SET status='PENDING',error_code=NULL,error_message=NULL,updated_at=?,completed_at=NULL
        WHERE id=? AND user_id=? AND tenant_id=? AND status='FAILED'`).run(now, id, userId, tenantId);
      if (result.changes) this.store.db.prepare(`UPDATE instant_apply_outbox SET status='PENDING',attempts=0,available_at=?,lease_until=NULL,updated_at=?
        WHERE session_id=?`).run(now, now, id);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
    const session = this.getSession(id, userId, tenantId);
    if (!session) throw new InstantApplyError('Intake session not found.', 'NOT_FOUND');
    if (session.status !== 'PENDING') throw new InstantApplyError('Only failed sessions can be retried.', 'CONFLICT');
    return session;
  }

  /** A durable outbox is the source of work; the in-process worker is only an executor. */
  async processPending(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (true) {
        const task = this.claimNext();
        if (!task) break;
        try {
          const result = task.snapshotJson
            ? await this.extractSnapshot(JSON.parse(task.snapshotJson) as JobPageSnapshot, task.sourceUrl)
            : await this.extract(task.sourceUrl);
          if (!result.job.title && !result.job.description) throw new Error('NO_JOB_CONTENT');
          const now = new Date().toISOString();
          this.store.db.exec('BEGIN IMMEDIATE');
          try {
            this.store.db.prepare(`UPDATE instant_apply_sessions SET status='EXTRACTED',job_json=?,content_hash=?,extraction_method=?,
              error_code=NULL,error_message=NULL,updated_at=?,completed_at=? WHERE id=? AND status='PROCESSING'`)
              .run(JSON.stringify(result.job), result.contentHash, result.method, now, now, task.sessionId);
            this.store.db.prepare(`UPDATE instant_apply_outbox SET status='COMPLETED',lease_until=NULL,updated_at=? WHERE id=? AND status='PROCESSING'`).run(now, task.outboxId);
            // The bounded snapshot is retained only until extraction has completed.
            this.store.db.prepare('DELETE FROM instant_apply_snapshots WHERE session_id=?').run(task.sessionId);
            this.store.db.exec('COMMIT');
          } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
        } catch {
          const now = new Date().toISOString();
          this.store.db.prepare(`UPDATE instant_apply_sessions SET status='FAILED',error_code='EXTRACTION_FAILED',
            error_message='We could not extract a usable job description from this page.',updated_at=?,completed_at=?
            WHERE id=? AND status='PROCESSING'`).run(now, now, task.sessionId);
          this.store.db.prepare(`UPDATE instant_apply_outbox SET status='FAILED',lease_until=NULL,updated_at=? WHERE id=? AND status='PROCESSING'`).run(now, task.outboxId);
        }
      }
    } finally { this.processing = false; }
  }

  private claimNext(): { outboxId: string; sessionId: string; sourceUrl: string; snapshotJson: string | null } | null {
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + 60_000).toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.store.db.prepare(`SELECT o.id AS outboxId,o.session_id AS sessionId,s.source_url AS sourceUrl,p.snapshot_json AS snapshotJson
        FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id
        LEFT JOIN instant_apply_snapshots p ON p.session_id=s.id
        WHERE (o.status='PENDING' AND o.available_at<=?) OR (o.status='PROCESSING' AND o.lease_until<=?)
        ORDER BY o.created_at LIMIT 1`).get(nowIso, nowIso) as { outboxId: string; sessionId: string; sourceUrl: string; snapshotJson: string | null } | undefined;
      if (!row) { this.store.db.exec('COMMIT'); return null; }
      const changed = this.store.db.prepare(`UPDATE instant_apply_outbox SET status='PROCESSING',attempts=attempts+1,lease_until=?,updated_at=?
        WHERE id=? AND status IN ('PENDING','PROCESSING')`).run(leaseUntil, nowIso, row.outboxId);
      if (!changed.changes) { this.store.db.exec('COMMIT'); return null; }
      this.store.db.prepare(`UPDATE instant_apply_sessions SET status='PROCESSING',updated_at=?
        WHERE id=? AND status IN ('PENDING','PROCESSING')`).run(nowIso, row.sessionId);
      this.store.db.exec('COMMIT');
      return row;
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }
}

function validateSnapshot(value: unknown): JobPageSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InstantApplyError('The captured page snapshot is invalid.', 'VALIDATION');
  }
  const input = value as Record<string, unknown>;
  const allowed = new Set(['title', 'description', 'siteName', 'visibleText', 'structuredData']);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw new InstantApplyError('The captured page snapshot contains unsupported fields.', 'VALIDATION');
  }
  const bounded = (field: string, max: number, required = false): string | null => {
    const item = input[field];
    if ((item === null || item === undefined) && !required) return null;
    if (typeof item !== 'string' || (required && !item.trim()) || item.length > max) {
      throw new InstantApplyError('The captured page snapshot exceeds the allowed shape or size.', 'VALIDATION');
    }
    return item.trim();
  };
  const structuredDataInput = input.structuredData;
  if (!Array.isArray(structuredDataInput) || structuredDataInput.length > 3
    || structuredDataInput.some((item) => typeof item !== 'string' || item.length > 8_000)) {
    throw new InstantApplyError('The captured page snapshot contains invalid structured data.', 'VALIDATION');
  }
  const snapshot: JobPageSnapshot = {
    title: bounded('title', 300) ?? '',
    description: bounded('description', 1_000),
    siteName: bounded('siteName', 200),
    visibleText: bounded('visibleText', 12_000, true) ?? '',
    structuredData: structuredDataInput as string[],
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > 20_000) {
    throw new InstantApplyError('The captured page snapshot is too large.', 'VALIDATION');
  }
  return snapshot;
}
