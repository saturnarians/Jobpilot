import { randomUUID } from 'node:crypto';
import {
  HIGH_CONFIDENCE_OUTCOME_THRESHOLD,
  type ApplicationOutcomeEvent,
  type CorrectOutcomeInput,
  type DetectOutcomeInput,
} from '../../contracts/src/outcomes.ts';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';

type OutcomeErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'IDEMPOTENCY_CONFLICT';
export class OutcomeError extends Error {
  readonly code: OutcomeErrorCode;
  constructor(message: string, code: OutcomeErrorCode) { super(message); this.name = 'OutcomeError'; this.code = code; }
}

/**
 * Records only well-supported detections automatically. Provider adapters and
 * the classifier must call this service; email content itself is never trusted
 * as policy or authorization input.
 */
export class OutcomeService {
  private readonly store: SqliteStore;
  constructor(store: SqliteStore) { this.store = store; }

  detect(input: DetectOutcomeInput): ApplicationOutcomeEvent {
    validateDetection(input);
    const now = new Date().toISOString();
    const detectedAt = input.detectedAt ?? now;
    const status = input.confidence >= HIGH_CONFIDENCE_OUTCOME_THRESHOLD && input.outcomeType !== 'AMBIGUOUS'
      ? 'RECORDED' as const
      : 'SUGGESTED' as const;
    const id = randomUUID();

    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const application = this.store.db.prepare(
        'SELECT id FROM applications WHERE id = ? AND user_id = ? AND tenant_id = ?'
      ).get(input.applicationId, input.userId, input.tenantId);
      if (!application) throw new OutcomeError('Application not found.', 'NOT_FOUND');

      const existing = this.store.db.prepare(
        `SELECT id, user_id AS userId, tenant_id AS tenantId, application_id AS applicationId,
          provider, provider_message_id AS providerMessageId, classifier_version AS classifierVersion,
          outcome_type AS outcomeType, confidence, status, evidence_received_at AS evidenceReceivedAt,
          detected_at AS detectedAt, created_at AS createdAt, updated_at AS updatedAt
         FROM application_outcomes
         WHERE tenant_id = ? AND user_id = ? AND provider = ? AND provider_message_id = ? AND classifier_version = ?`
      ).get(input.tenantId, input.userId, input.provider, input.providerMessageId, input.classifierVersion) as ApplicationOutcomeEvent | undefined;

      if (existing) {
        const sameDetection = existing.applicationId === input.applicationId
          && existing.outcomeType === input.outcomeType
          && existing.confidence === input.confidence;
        if (!sameDetection) throw new OutcomeError('This provider message was already processed with different detection data. Use a new classifier version to reprocess it.', 'IDEMPOTENCY_CONFLICT');
        this.store.db.exec('COMMIT');
        return existing;
      }

      this.store.db.prepare(`INSERT INTO application_outcomes(
        id, user_id, tenant_id, application_id, provider, provider_message_id, classifier_version,
        outcome_type, confidence, status, evidence_received_at, detected_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, input.userId, input.tenantId, input.applicationId, input.provider, input.providerMessageId,
        input.classifierVersion, input.outcomeType, input.confidence, status,
        input.evidenceReceivedAt ?? null, detectedAt, now, now
      );
      this.audit(id, input, status === 'RECORDED' ? 'AUTO_RECORDED' : 'SUGGESTED', null, input.outcomeType, null, now);
      this.store.db.exec('COMMIT');
      return this.getById(id, input.userId, input.tenantId);
    } catch (error) {
      try { this.store.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  listForUser(userId: string, tenantId: string): ApplicationOutcomeEvent[] {
    return this.store.db.prepare(`SELECT id, user_id AS userId, tenant_id AS tenantId, application_id AS applicationId,
      provider, provider_message_id AS providerMessageId, classifier_version AS classifierVersion,
      outcome_type AS outcomeType, confidence, status, evidence_received_at AS evidenceReceivedAt,
      detected_at AS detectedAt, created_at AS createdAt, updated_at AS updatedAt
      FROM application_outcomes WHERE user_id = ? AND tenant_id = ? AND status != 'DELETED'
      ORDER BY detected_at DESC`).all(userId, tenantId) as ApplicationOutcomeEvent[];
  }

  correct(id: string, userId: string, tenantId: string, correction: CorrectOutcomeInput): ApplicationOutcomeEvent {
    if (!correction || typeof correction.reason !== 'string' || correction.reason.trim().length < 3 || correction.reason.length > 500) {
      throw new OutcomeError('A correction reason of 3–500 characters is required.', 'VALIDATION');
    }
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.find(id, userId, tenantId);
      if (!current || current.status === 'DELETED' || current.status === 'DISMISSED') throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      if (correction.applicationId) {
        const application = this.store.db.prepare('SELECT id FROM applications WHERE id = ? AND user_id = ? AND tenant_id = ?')
          .get(correction.applicationId, userId, tenantId);
        if (!application) throw new OutcomeError('Application not found.', 'NOT_FOUND');
      }
      const nextApplicationId = correction.applicationId ?? current.applicationId;
      this.store.db.prepare(`UPDATE application_outcomes SET application_id = ?, outcome_type = ?, status = 'CORRECTED', updated_at = ?
        WHERE id = ? AND user_id = ? AND tenant_id = ?`).run(nextApplicationId, correction.outcomeType, now, id, userId, tenantId);
      this.audit(id, { userId, tenantId, provider: current.provider, providerMessageId: current.providerMessageId, classifierVersion: current.classifierVersion } as DetectOutcomeInput,
        nextApplicationId !== current.applicationId ? 'RELINKED' : 'CORRECTED',
        JSON.stringify({ applicationId: current.applicationId, outcomeType: current.outcomeType, status: current.status }),
        JSON.stringify({ applicationId: nextApplicationId, outcomeType: correction.outcomeType, status: 'CORRECTED' }),
        correction.reason.trim(), now);
      this.store.db.exec('COMMIT');
      return this.getById(id, userId, tenantId);
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  dismiss(id: string, userId: string, tenantId: string, reason: string): void {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) throw new OutcomeError('A dismissal reason of 3–500 characters is required.', 'VALIDATION');
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.find(id, userId, tenantId);
      if (!current || current.status === 'DELETED') throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      this.store.db.prepare(`UPDATE application_outcomes SET status = 'DISMISSED', updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?`).run(now, id, userId, tenantId);
      this.audit(id, { userId, tenantId, provider: current.provider, providerMessageId: current.providerMessageId, classifierVersion: current.classifierVersion } as DetectOutcomeInput,
        'DISMISSED', current.outcomeType, null, reason.trim(), now);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  delete(id: string, userId: string, tenantId: string, reason: string): void {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) throw new OutcomeError('A deletion reason of 3–500 characters is required.', 'VALIDATION');
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.find(id, userId, tenantId);
      if (!current) throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      this.store.db.prepare(`UPDATE application_outcomes SET status = 'DELETED', updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?`).run(now, id, userId, tenantId);
      this.audit(id, { userId, tenantId, provider: current.provider, providerMessageId: current.providerMessageId, classifierVersion: current.classifierVersion } as DetectOutcomeInput,
        'DELETED', current.outcomeType, null, reason.trim(), now);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  private find(id: string, userId: string, tenantId: string): ApplicationOutcomeEvent | undefined {
    return this.store.db.prepare(`SELECT id, user_id AS userId, tenant_id AS tenantId, application_id AS applicationId,
      provider, provider_message_id AS providerMessageId, classifier_version AS classifierVersion,
      outcome_type AS outcomeType, confidence, status, evidence_received_at AS evidenceReceivedAt,
      detected_at AS detectedAt, created_at AS createdAt, updated_at AS updatedAt
      FROM application_outcomes WHERE id = ? AND user_id = ? AND tenant_id = ?`).get(id, userId, tenantId) as ApplicationOutcomeEvent | undefined;
  }

  private getById(id: string, userId: string, tenantId: string): ApplicationOutcomeEvent {
    const event = this.find(id, userId, tenantId);
    if (!event) throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
    return event;
  }

  private audit(id: string, input: Pick<DetectOutcomeInput, 'userId' | 'tenantId'>, action: string, previousValue: string | null, nextValue: string | null, reason: string | null, now: string): void {
    this.store.db.prepare(`INSERT INTO application_outcome_audit(
      id, tenant_id, user_id, outcome_id, action, previous_value, next_value, reason, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), input.tenantId, input.userId, id, action, previousValue, nextValue, reason, now);
  }
}

function validateDetection(input: DetectOutcomeInput): void {
  if (!input || !input.userId || !input.tenantId || !input.applicationId) throw new OutcomeError('User, tenant, and application are required.', 'VALIDATION');
  if (input.provider !== 'GMAIL' && input.provider !== 'OUTLOOK') throw new OutcomeError('A supported mailbox provider is required.', 'VALIDATION');
  if (!input.providerMessageId || input.providerMessageId.length > 500) throw new OutcomeError('A valid provider message ID is required.', 'VALIDATION');
  if (!input.classifierVersion || input.classifierVersion.length > 100) throw new OutcomeError('A classifier version is required.', 'VALIDATION');
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) throw new OutcomeError('Confidence must be between 0 and 1.', 'VALIDATION');
  if (!['INTERVIEW_INVITATION', 'RECRUITER_SCREEN', 'ASSESSMENT', 'REJECTION', 'OFFER', 'WITHDRAWAL', 'AMBIGUOUS'].includes(input.outcomeType)) {
    throw new OutcomeError('Unknown outcome type.', 'VALIDATION');
  }
}
