import { randomUUID } from 'node:crypto';
import {
  HIGH_CONFIDENCE_OUTCOME_THRESHOLD,
  type ApplicationOutcomeEvent,
  type CorrectOutcomeInput,
  type DetectOutcomeInput,
} from '../../contracts/src/outcomes.ts';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';

type OutcomeErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'IDEMPOTENCY_CONFLICT';
export class OutcomeError extends Error {
  readonly code: OutcomeErrorCode;
  constructor(message: string, code: OutcomeErrorCode) { super(message); this.name = 'OutcomeError'; this.code = code; }
}

const OUTCOME_COLUMNS = `id, user_id AS "userId", tenant_id AS "tenantId", application_id AS "applicationId",
  provider, provider_message_id AS "providerMessageId", classifier_version AS "classifierVersion",
  outcome_type AS "outcomeType", confidence, status, evidence_received_at AS "evidenceReceivedAt",
  detected_at AS "detectedAt", created_at AS "createdAt", updated_at AS "updatedAt"`;

/** Provider detections are persisted with tenant-scoped idempotency and an audit trail. */
export class OutcomeService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async detect(input: DetectOutcomeInput): Promise<ApplicationOutcomeEvent> {
    validateDetection(input);
    const now = new Date().toISOString();
    const detectedAt = input.detectedAt ?? now;
    const status = input.confidence >= HIGH_CONFIDENCE_OUTCOME_THRESHOLD && input.outcomeType !== 'AMBIGUOUS'
      ? 'RECORDED' as const : 'SUGGESTED' as const;
    const id = randomUUID();

    return this.database.transaction(async (tx) => {
      const application = await tx.queryOne<{ id: string }>(
        'SELECT id FROM applications WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
        [input.applicationId,input.userId,input.tenantId]);
      if (!application) throw new OutcomeError('Application not found.', 'NOT_FOUND');

      const existing = await tx.queryOne<ApplicationOutcomeEvent>(`SELECT ${OUTCOME_COLUMNS}
        FROM application_outcomes
        WHERE tenant_id=$1 AND user_id=$2 AND provider=$3 AND provider_message_id=$4 AND classifier_version=$5`,
        [input.tenantId,input.userId,input.provider,input.providerMessageId,input.classifierVersion]);
      if (existing) {
        const sameDetection = existing.applicationId === input.applicationId
          && existing.outcomeType === input.outcomeType && existing.confidence === input.confidence;
        if (!sameDetection) throw new OutcomeError('This provider message was already processed with different detection data. Use a new classifier version to reprocess it.', 'IDEMPOTENCY_CONFLICT');
        return existing;
      }

      await tx.execute(`INSERT INTO application_outcomes(
        id,user_id,tenant_id,application_id,provider,provider_message_id,classifier_version,
        outcome_type,confidence,status,evidence_received_at,detected_at,created_at,updated_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id,input.userId,input.tenantId,input.applicationId,input.provider,input.providerMessageId,
        input.classifierVersion,input.outcomeType,input.confidence,status,input.evidenceReceivedAt ?? null,detectedAt,now,now]);
      await this.audit(tx,id,input,status === 'RECORDED' ? 'AUTO_RECORDED' : 'SUGGESTED',null,input.outcomeType,null,now);
      const event = await this.getById(tx,id,input.userId,input.tenantId);
      return event;
    });
  }

  async listForUser(userId: string, tenantId: string): Promise<ApplicationOutcomeEvent[]> {
    return this.database.query<ApplicationOutcomeEvent>(`SELECT ${OUTCOME_COLUMNS}
      FROM application_outcomes WHERE user_id=$1 AND tenant_id=$2 AND status <> 'DELETED'
      ORDER BY detected_at DESC`,[userId,tenantId]);
  }

  async correct(id: string, userId: string, tenantId: string, correction: CorrectOutcomeInput): Promise<ApplicationOutcomeEvent> {
    if (!correction || typeof correction.reason !== 'string' || correction.reason.trim().length < 3 || correction.reason.length > 500) {
      throw new OutcomeError('A correction reason of 3–500 characters is required.', 'VALIDATION');
    }
    const now = new Date().toISOString();
    return this.database.transaction(async (tx) => {
      const current = await this.find(tx,id,userId,tenantId,true);
      if (!current || current.status === 'DELETED' || current.status === 'DISMISSED') throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      if (correction.applicationId) {
        const application = await tx.queryOne<{ id: string }>(
          'SELECT id FROM applications WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
          [correction.applicationId,userId,tenantId]);
        if (!application) throw new OutcomeError('Application not found.', 'NOT_FOUND');
      }
      const nextApplicationId = correction.applicationId ?? current.applicationId;
      await tx.execute(`UPDATE application_outcomes SET application_id=$1,outcome_type=$2,status='CORRECTED',updated_at=$3
        WHERE id=$4 AND user_id=$5 AND tenant_id=$6`,
        [nextApplicationId,correction.outcomeType,now,id,userId,tenantId]);
      await this.audit(tx,id,{userId,tenantId},nextApplicationId !== current.applicationId ? 'RELINKED' : 'CORRECTED',
        JSON.stringify({applicationId:current.applicationId,outcomeType:current.outcomeType,status:current.status}),
        JSON.stringify({applicationId:nextApplicationId,outcomeType:correction.outcomeType,status:'CORRECTED'}),
        correction.reason.trim(),now);
      return this.getById(tx,id,userId,tenantId);
    });
  }

  async dismiss(id: string, userId: string, tenantId: string, reason: string): Promise<void> {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) throw new OutcomeError('A dismissal reason of 3–500 characters is required.', 'VALIDATION');
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const current = await this.find(tx,id,userId,tenantId,true);
      if (!current || current.status === 'DELETED') throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      await tx.execute(`UPDATE application_outcomes SET status='DISMISSED',updated_at=$1 WHERE id=$2 AND user_id=$3 AND tenant_id=$4`,[now,id,userId,tenantId]);
      await this.audit(tx,id,{userId,tenantId},'DISMISSED',current.outcomeType,null,reason.trim(),now);
    });
  }

  async delete(id: string, userId: string, tenantId: string, reason: string): Promise<void> {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) throw new OutcomeError('A deletion reason of 3–500 characters is required.', 'VALIDATION');
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      const current = await this.find(tx,id,userId,tenantId,true);
      if (!current) throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
      await tx.execute(`UPDATE application_outcomes SET status='DELETED',updated_at=$1 WHERE id=$2 AND user_id=$3 AND tenant_id=$4`,[now,id,userId,tenantId]);
      await this.audit(tx,id,{userId,tenantId},'DELETED',current.outcomeType,null,reason.trim(),now);
    });
  }

  private find(tx: QueryExecutor, id: string, userId: string, tenantId: string, lock = false): Promise<ApplicationOutcomeEvent | undefined> {
    return tx.queryOne<ApplicationOutcomeEvent>(`SELECT ${OUTCOME_COLUMNS}
      FROM application_outcomes WHERE id=$1 AND user_id=$2 AND tenant_id=$3${lock ? ' FOR UPDATE' : ''}`,[id,userId,tenantId]);
  }

  private async getById(tx: QueryExecutor,id: string,userId: string,tenantId: string): Promise<ApplicationOutcomeEvent> {
    const event = await this.find(tx,id,userId,tenantId);
    if (!event) throw new OutcomeError('Outcome event not found.', 'NOT_FOUND');
    return event;
  }

  private async audit(tx: QueryExecutor,id: string,input: Pick<DetectOutcomeInput,'userId'|'tenantId'>,action: string,
    previousValue: string | null,nextValue: string | null,reason: string | null,now: string): Promise<void> {
    await tx.execute(`INSERT INTO application_outcome_audit(
      id,tenant_id,user_id,outcome_id,action,previous_value,next_value,reason,occurred_at
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [randomUUID(),input.tenantId,input.userId,id,action,previousValue,nextValue,reason,now]);
  }
}

function validateDetection(input: DetectOutcomeInput): void {
  if (!input || !input.userId || !input.tenantId || !input.applicationId) throw new OutcomeError('User, tenant, and application are required.', 'VALIDATION');
  if (input.provider !== 'GMAIL' && input.provider !== 'OUTLOOK') throw new OutcomeError('A supported mailbox provider is required.', 'VALIDATION');
  if (!input.providerMessageId || input.providerMessageId.length > 500) throw new OutcomeError('A valid provider message ID is required.', 'VALIDATION');
  if (!input.classifierVersion || input.classifierVersion.length > 100) throw new OutcomeError('A classifier version is required.', 'VALIDATION');
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) throw new OutcomeError('Confidence must be between 0 and 1.', 'VALIDATION');
  if (!['INTERVIEW_INVITATION','RECRUITER_SCREEN','ASSESSMENT','REJECTION','OFFER','WITHDRAWAL','AMBIGUOUS'].includes(input.outcomeType)) {
    throw new OutcomeError('Unknown outcome type.', 'VALIDATION');
  }
}
