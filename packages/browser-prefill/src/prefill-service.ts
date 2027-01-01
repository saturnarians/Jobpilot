/**
 * Durable, tenant-scoped prefill rehearsals. The table row is the work item (ADR-0002: one process,
 * persisted work that survives restarts). REHEARSAL runs never submit. SUBMIT runs exist behind the
 * autopilot flags (off by default) and are never re-run after a crash: they become SUBMISSION_UNKNOWN.
 */
import { randomUUID } from 'node:crypto';
import type { StepChooser } from '../../step-chooser/src/decision-model.ts';
import { priorityOf, readTenantFairShare, recordTurn, turnOrder } from '../../persistence/src/fair-turns.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { PlanFact, PlanMaterials } from './field-plan.ts';
import { AUTOPILOT_OFF, type AutopilotFlags } from './autopilot.ts';
import type { SavedAnswer } from '../../application-answers/src/answers.ts';
import {
  NAMED_PORTALS, PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, resolvePrefillTarget, runPrefillRehearsal, type FieldMapper,
  type AnswerDrafter, type BrowserSession, type FieldReport, type PrefillAdapterId, type RehearsalStatus,
} from './prefill-rehearsal.ts';

export type RehearsalRecordStatus = 'QUEUED' | 'RUNNING' | RehearsalStatus;
export interface StoredFieldReport {
  label: string; kind: FieldReport['kind']; required: boolean; status: FieldReport['status'];
  filled: boolean; verified: boolean; locatedByAi: boolean; source: FieldReport['source'] | null; reason: string;
  /** The question as the user reads it, and the answers it offers (absent on older reports and free-text questions). */
  question?: string; options?: string[];
  /** Absent on reports stored before AI drafting existed. */
  draftedByAi?: boolean;
}
export interface RehearsalRecord {
  id: string; sessionId: string; formUrl: string; adapterId: PrefillAdapterId; mode: 'REHEARSAL' | 'SUBMIT'; status: RehearsalRecordStatus;
  reason: string | null; fields: StoredFieldReport[]; hasScreenshot: boolean; submitted: boolean;
  /** For an approved submit: the reviewed rehearsal it came from (ADR-0003). */
  approvedFrom: string | null;
  /** True when a finished rehearsal recorded what it filled, so it can be approved for submission. */
  approvable: boolean;
  createdAt: string; updatedAt: string; completedAt: string | null;
}

export class PrefillError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'PREFILL_DISABLED';
  constructor(message: string, code: PrefillError['code']) { super(message); this.code = code; this.name = 'PrefillError'; }
}

/** Everything a run needs, loaded at run time so it reflects the latest confirmed facts and approvals. */
export interface RehearsalInputs {
  facts: PlanFact[]; materials: PlanMaterials; answers?: SavedAnswer[]; cleanup?: () => Promise<void>;
  /** Per job, because drafting needs that job's generation consent. Absent: open questions are left for the user. */
  draftAnswers?: AnswerDrafter;
  /** The user's own decision model (packages/step-chooser), when they saved their own AI key. */
  chooseStep?: StepChooser;
}
export interface PrefillServiceDependencies {
  /** Running forms per tenant before other tenants go first (JOBPILOT_TENANT_FAIR_SHARE, fair-turns.ts). */
  tenantFairShare?: number;
  loadInputs: (task: { sessionId: string; userId: string; tenantId: string }) => Promise<RehearsalInputs>;
  openSession: () => Promise<BrowserSession>;
  enabledAdapters: () => Set<PrefillAdapterId>;
  /** Autopilot flags; all off when omitted. */
  autopilot?: () => AutopilotFlags;
  /** Each user chooses autopilot submit for themselves (execution mode AUTONOMOUS). */
  userAllowsSubmit?: (userId: string, tenantId: string) => Promise<boolean>;
  /**
   * Approved submit (ADR-0003): the user reviewed a fill and tapped Submit. Allowed in APPROVAL_REQUIRED and AUTONOMOUS
   * modes, never in MANUAL. Absent: approvals are refused.
   */
  userAllowsApprovedSubmit?: (userId: string, tenantId: string) => Promise<boolean>;
  /** Dev-only wait for a person to solve a visible check (see runPrefillRehearsal). */
  humanChallengeWaitMs?: number;
  /** Public-address check for the generic adapter (DNS resolves to public IPs only). Without it, generic runs are blocked. */
  isPublicUrl?: (url: string) => Promise<boolean>;
  /** AI mapping for fields the rules could not place; null/undefined keeps filling rules-only. */
  mapFields?: FieldMapper | null;
  now?: () => Date;
}

const MAX_ATTEMPTS = 2;
const LEASE_MS = 3 * 60_000;
const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;
/** A review older than this cannot be approved: forms and facts change, so the user must look again. */
export const REVIEW_APPROVAL_WINDOW_MS = 24 * 60 * 60_000;
const SCREENSHOT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const COLUMNS = `id,session_id AS "sessionId",form_url AS "formUrl",adapter_id AS "adapterId",mode,status,reason,report_json AS "reportJson",submitted,
  screenshot_base64 IS NOT NULL AS "hasScreenshot",approved_from AS "approvedFrom",plan_fingerprint IS NOT NULL AS "approvable",
  created_at AS "createdAt",updated_at AS "updatedAt",completed_at AS "completedAt"`;

type Row = Omit<RehearsalRecord, 'fields' | 'hasScreenshot' | 'submitted' | 'approvable'> & { reportJson: string | null; hasScreenshot: number | boolean;
  submitted: number | boolean; approvable: number | boolean };
const toRecord = (row: Row): RehearsalRecord => {
  const { reportJson, hasScreenshot, submitted, approvable, ...rest } = row;
  return { ...rest, fields: reportJson ? JSON.parse(reportJson) as StoredFieldReport[] : [], hasScreenshot: Boolean(hasScreenshot), submitted: Boolean(submitted),
    approvable: Boolean(approvable) && rest.mode === 'REHEARSAL' && rest.status === 'READY_FOR_REVIEW' };
};

export class PrefillRehearsalService {
  private readonly database: DatabasePort;
  private readonly deps: PrefillServiceDependencies;
  private processing = false;

  constructor(database: DatabasePort, deps: PrefillServiceDependencies) { this.database = database; this.deps = deps; }
  private now(): Date { return this.deps.now?.() ?? new Date(); }
  private flags(): AutopilotFlags { return this.deps.autopilot?.() ?? AUTOPILOT_OFF; }
  private async userAllowsSubmit(userId: string, tenantId: string): Promise<boolean> { return this.deps.userAllowsSubmit ? this.deps.userAllowsSubmit(userId, tenantId) : false; }
  private async userAllowsApprovedSubmit(userId: string, tenantId: string): Promise<boolean> {
    return this.deps.userAllowsApprovedSubmit ? this.deps.userAllowsApprovedSubmit(userId, tenantId) : false;
  }

  /**
   * Records consent and queues a rehearsal. `formUrl` defaults to the session's job URL; it must be an
   * exact Greenhouse/Lever form whose adapter this deployment has enabled.
   *
   * `approvedFrom` (SUBMIT only) names a finished rehearsal the user reviewed and approved: the submit run re-fills the
   * form and clicks only if the fill matches what the user saw (ADR-0003). Without it, SUBMIT is the autopilot path.
   */
  async request(input: { userId: string; tenantId: string; sessionId: string; sourceUrl: string; formUrl?: string | null; idempotencyKey: string; consent: unknown;
    mode?: 'REHEARSAL' | 'SUBMIT'; submitConsent?: unknown; approvedFrom?: string | null }): Promise<{ record: RehearsalRecord; created: boolean }> {
    const mode = input.mode ?? 'REHEARSAL';
    if (mode !== 'REHEARSAL' && mode !== 'SUBMIT') throw new PrefillError('Unknown mode.', 'VALIDATION');
    if (input.consent !== true) throw new PrefillError('Confirm that JobPilot may fill (never submit) this form with your confirmed facts.', 'VALIDATION');
    const key = input.idempotencyKey;
    if (typeof key !== 'string' || !key.trim() || key.length > 128 || /[\r\n]/.test(key)) throw new PrefillError('A valid Idempotency-Key header is required.', 'VALIDATION');
    if (input.formUrl !== undefined && input.formUrl !== null && (typeof input.formUrl !== 'string' || input.formUrl.length > 2048)) throw new PrefillError('The form URL is invalid.', 'VALIDATION');
    const enabled = this.deps.enabledAdapters();
    const target = resolvePrefillTarget(input.formUrl || input.sourceUrl, enabled.has('generic-rehearsal'));
    if (!target) throw new PrefillError(enabled.has('generic-rehearsal')
      ? 'This page cannot be filled automatically (it must be a public HTTPS form, and some sites are never filled). Paste the form link if the job page embeds one.'
      : `Prefill supports public ${NAMED_PORTALS} application forms. Paste the form link if the job page embeds one.`, 'VALIDATION');
    const approvedFrom = input.approvedFrom ?? null;
    if (approvedFrom !== null && (mode !== 'SUBMIT' || typeof approvedFrom !== 'string' || !/^[0-9a-f-]{36}$/i.test(approvedFrom))) {
      throw new PrefillError('An approval must name the reviewed fill.', 'VALIDATION');
    }
    if (!enabled.has(target.adapterId)) throw new PrefillError('Prefill is not enabled for this portal on this server.', 'PREFILL_DISABLED');
    if (mode === 'SUBMIT') {
      const flags = this.flags();
      // Sites without their own adapter: only an approved submit of a reviewed fill (ADR-0003), never autopilot.
      if (target.adapterId === 'generic-rehearsal' && !approvedFrom) throw new PrefillError('Automatic submission is never used on sites JobPilot does not recognise. Fill it here, then submit it yourself.', 'PREFILL_DISABLED');
      if (!flags.submit || !flags.submitAdapters.has(target.adapterId)) throw new PrefillError('Automatic submission is turned off on this server.', 'PREFILL_DISABLED');
      if (input.submitConsent !== true) throw new PrefillError('Confirm that JobPilot may submit this application for you.', 'VALIDATION');
      if (approvedFrom) {
        if (!await this.userAllowsApprovedSubmit(input.userId, input.tenantId)) throw new PrefillError('Your execution mode is Manual, so JobPilot never submits for you. Submit it on the employer site yourself, or change the mode in your settings.', 'PREFILL_DISABLED');
      } else if (!await this.userAllowsSubmit(input.userId, input.tenantId)) {
        throw new PrefillError('Automatic submission is off in your settings. Set your execution mode to Autonomous to use it.', 'PREFILL_DISABLED');
      }
    }

    const id = randomUUID();
    const now = this.now().toISOString();
    return this.database.transaction(async (tx) => {
      const existing = await tx.queryOne<Row & { formUrlKey: string; sessionKey: string }>(`SELECT ${COLUMNS},form_url AS "formUrlKey",session_id AS "sessionKey" FROM prefill_rehearsals
        WHERE user_id=$1 AND tenant_id=$2 AND idempotency_key=$3`, [input.userId, input.tenantId, key]);
      if (existing) {
        if (existing.sessionKey !== input.sessionId || existing.formUrlKey !== target.formUrl) throw new PrefillError('This idempotency key was already used for a different rehearsal.', 'CONFLICT');
        const { formUrlKey: _f, sessionKey: _s, ...row } = existing;
        return { record: toRecord(row), created: false };
      }
      const active = await tx.queryOne<{ id: string }>(`SELECT id FROM prefill_rehearsals WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3 AND status IN ('QUEUED','RUNNING')`,
        [input.sessionId, input.userId, input.tenantId]);
      if (active) throw new PrefillError('A rehearsal for this job is already running.', 'CONFLICT');
      if (mode === 'SUBMIT') {
        // Never submit twice, and never after an unknown outcome: the user must check the portal first.
        // The same form counts even when its link was sent again as a new job session.
        const prior = await tx.queryOne<{ id: string }>(`SELECT id FROM prefill_rehearsals WHERE (session_id=$1 OR form_url=$4) AND user_id=$2 AND tenant_id=$3 AND status IN ('SUBMITTED','SUBMISSION_UNKNOWN')`,
          [input.sessionId, input.userId, input.tenantId, target.formUrl]);
        if (prior) throw new PrefillError('This application was already submitted, or its submission is unknown. Check the portal before trying again.', 'CONFLICT');
      }
      let approvedFingerprint: string | null = null;
      if (approvedFrom) {
        // The approved run must be this user's finished, unchanged review of this job's form, and recent.
        const reviewed = await tx.queryOne<{ fingerprint: string | null; formUrl: string; status: string; mode: string; completedAt: string | null }>(
          `SELECT CASE WHEN screenshot_base64 IS NULL THEN NULL ELSE plan_fingerprint END AS fingerprint,form_url AS "formUrl",status,mode,completed_at AS "completedAt" FROM prefill_rehearsals
           WHERE id=$1 AND session_id=$2 AND user_id=$3 AND tenant_id=$4`, [approvedFrom, input.sessionId, input.userId, input.tenantId]);
        if (!reviewed) throw new PrefillError('The reviewed fill was not found.', 'NOT_FOUND');
        if (reviewed.mode !== 'REHEARSAL' || reviewed.status !== 'READY_FOR_REVIEW' || !reviewed.fingerprint) {
          // No picture means the user could not have seen what would be sent.
          throw new PrefillError('Only a complete, pictured fill with nothing left for you can be approved. Finish it on the employer site yourself.', 'CONFLICT');
        }
        if (reviewed.formUrl !== target.formUrl) throw new PrefillError('The approval is for a different form.', 'CONFLICT');
        if (!reviewed.completedAt || this.now().getTime() - Date.parse(reviewed.completedAt) > REVIEW_APPROVAL_WINDOW_MS) {
          throw new PrefillError('That review is more than a day old. Fill the form again and review it before approving.', 'CONFLICT');
        }
        const newer = await tx.queryOne<{ id: string }>(`SELECT id FROM prefill_rehearsals WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3 AND created_at>(
          SELECT created_at FROM prefill_rehearsals WHERE id=$4)`, [input.sessionId, input.userId, input.tenantId, approvedFrom]);
        if (newer) throw new PrefillError('There is a newer fill for this job. Approve that one instead.', 'CONFLICT');
        approvedFingerprint = reviewed.fingerprint;
      }
      await tx.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,mode,consent_scope,consented_at,submit_consented_at,status,
        approved_from,approved_fingerprint,created_at,updated_at,priority)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'QUEUED',$12,$13,$14,$15,${priorityOf(key)})`,
        [id, input.sessionId, input.userId, input.tenantId, key, target.formUrl, target.adapterId, mode, PREFILL_CONSENT_SCOPE, now, mode === 'SUBMIT' ? now : null,
          approvedFrom, approvedFingerprint, now, now]);
      const row = await tx.queryOne<Row>(`SELECT ${COLUMNS} FROM prefill_rehearsals WHERE id=$1`, [id]);
      return { record: toRecord(row!), created: true };
    });
  }

  /** The run created with this idempotency key, owner-scoped (to recover a request whose caller crashed before saving the id). */
  async byIdempotencyKey(userId: string, tenantId: string, key: string): Promise<RehearsalRecord | null> {
    const row = await this.database.queryOne<Row>(`SELECT ${COLUMNS} FROM prefill_rehearsals WHERE user_id=$1 AND tenant_id=$2 AND idempotency_key=$3`, [userId, tenantId, key]);
    return row ? toRecord(row) : null;
  }

  /** One run by id, owner-scoped. */
  async get(userId: string, tenantId: string, id: string): Promise<RehearsalRecord | null> {
    const row = await this.database.queryOne<Row>(`SELECT ${COLUMNS} FROM prefill_rehearsals WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [id, userId, tenantId]);
    return row ? toRecord(row) : null;
  }

  async latest(userId: string, tenantId: string, sessionId: string): Promise<RehearsalRecord | null> {
    const row = await this.database.queryOne<Row>(`SELECT ${COLUMNS} FROM prefill_rehearsals WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3
      ORDER BY created_at DESC LIMIT 1`, [sessionId, userId, tenantId]);
    return row ? toRecord(row) : null;
  }

  /** The user's newest run per Instant Apply session, newest first (for the dashboard). */
  async recentForUser(userId: string, tenantId: string, limit = 20): Promise<RehearsalRecord[]> {
    const rows = await this.database.query<Row>(`SELECT ${COLUMNS} FROM prefill_rehearsals p WHERE user_id=$1 AND tenant_id=$2
      AND created_at = (SELECT MAX(created_at) FROM prefill_rehearsals q WHERE q.session_id = p.session_id AND q.user_id = p.user_id)
      ORDER BY updated_at DESC LIMIT $3`, [userId, tenantId, Math.min(Math.max(1, Math.trunc(limit)), 100)]);
    return rows.map(toRecord);
  }

  async screenshot(userId: string, tenantId: string, sessionId: string, id: string): Promise<Buffer | null> {
    const row = await this.database.queryOne<{ shot: string | null }>(`SELECT screenshot_base64 AS shot FROM prefill_rehearsals
      WHERE id=$1 AND session_id=$2 AND user_id=$3 AND tenant_id=$4`, [id, sessionId, userId, tenantId]);
    return row?.shot ? Buffer.from(row.shot, 'base64') : null;
  }

  /**
   * Claims and runs queued rehearsals until none are left. Each opens its own Chrome, so `concurrency` is the number
   * of browsers at once (JOBPILOT_PREFILL_CONCURRENCY; mind the RAM, roughly 300-500 MB per Chrome). Claims are
   * transactional, so this is also safe across several worker processes.
   */
  async processPending(concurrency = 1): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    let ran = 0; // tasks run in this pass, so callers can tell an idle poll from real work
    try {
      await this.expireScreenshots();
      const lanes = Math.max(1, Math.min(8, Math.trunc(concurrency) || 1));
      await Promise.all(Array.from({ length: lanes }, async () => {
        while (true) {
          const task = await this.claimNext();
          if (!task) break;
          ran += 1;
          await this.execute(task);
        }
      }));
    } finally { this.processing = false; }
    return ran;
  }

  private async claimNext() {
    const now = this.now();
    const nowIso = now.toISOString();
    return this.database.transaction(async (tx) => {
      // A RUNNING row with an expired lease belonged to a process that died; rehearsals never submit, so re-running is safe.
      // 1. Whose turn (fair-turns.ts): tenants under their fair share, clicks before the pipeline's own work, then the
      // tenant and user with the fewest browsers running and served longest ago. Reads only waiting and running rows.
      const turn = await tx.queryOne<{ userId: string }>(`WITH ready AS (
          SELECT user_id, tenant_id, MIN(priority) AS priority, MIN(created_at) AS first FROM (
            SELECT user_id, tenant_id, priority, created_at FROM prefill_rehearsals WHERE status = 'QUEUED'
            UNION ALL SELECT user_id, tenant_id, priority, created_at FROM prefill_rehearsals WHERE status = 'RUNNING' AND lease_until <= $1)
          GROUP BY user_id, tenant_id),
        busy AS (SELECT user_id, tenant_id FROM prefill_rehearsals WHERE status = 'RUNNING' AND lease_until > $1),
        t AS (SELECT tenant_id, COUNT(*) AS running FROM busy GROUP BY tenant_id),
        u AS (SELECT user_id, COUNT(*) AS running FROM busy GROUP BY user_id)
        SELECT r.user_id AS "userId" FROM ready r LEFT JOIN t ON t.tenant_id = r.tenant_id LEFT JOIN u ON u.user_id = r.user_id
        LEFT JOIN queue_turns q ON q.queue = 'prefill' AND q.user_id = r.user_id
        ORDER BY ${turnOrder('prefill', '$2')} LIMIT 1`, [nowIso, this.deps.tenantFairShare ?? readTenantFairShare()]);
      if (!turn) return null;
      // 2. That user's next form: their clicks first, then oldest.
      const row = await tx.queryOne<{ id: string; sessionId: string; userId: string; tenantId: string; formUrl: string; consentedAt: string; attempts: number;
        status: string; mode: 'REHEARSAL' | 'SUBMIT'; submitConsentedAt: string | null; approvedFingerprint: string | null }>(
        `SELECT id,session_id AS "sessionId",user_id AS "userId",tenant_id AS "tenantId",form_url AS "formUrl",consented_at AS "consentedAt",attempts,
         status,mode,submit_consented_at AS "submitConsentedAt",approved_fingerprint AS "approvedFingerprint"
         FROM prefill_rehearsals WHERE user_id = $1 AND (status='QUEUED' OR (status='RUNNING' AND lease_until<=$2))
         ORDER BY priority, created_at LIMIT 1 FOR UPDATE`, [turn.userId, nowIso]);
      if (!row) return null;
      await recordTurn(tx, 'prefill', row.userId, row.tenantId, nowIso);
      if (row.status === 'RUNNING' && row.mode === 'SUBMIT') {
        // A submit run that died may already have sent the form: record it as unknown, never run it again.
        await tx.execute(`UPDATE prefill_rehearsals SET status='SUBMISSION_UNKNOWN',reason=$1,lease_until=NULL,updated_at=$2,completed_at=$2 WHERE id=$3`,
          ['The submission was interrupted and may or may not have gone through. Check your email or the portal before trying again.', nowIso, row.id]);
        return { skip: true as const };
      }
      if (Number(row.attempts) >= MAX_ATTEMPTS) {
        await tx.execute(`UPDATE prefill_rehearsals SET status='FAILED',reason=$1,lease_until=NULL,updated_at=$2,completed_at=$2 WHERE id=$3`,
          ['The rehearsal stopped unexpectedly twice. Nothing was submitted.', nowIso, row.id]);
        return { skip: true as const };
      }
      await tx.execute(`UPDATE prefill_rehearsals SET status='RUNNING',attempts=attempts+1,lease_until=$1,updated_at=$2 WHERE id=$3`,
        [new Date(now.getTime() + LEASE_MS).toISOString(), nowIso, row.id]);
      return row;
    });
  }

  private async execute(task: NonNullable<Awaited<ReturnType<PrefillRehearsalService['claimNext']>>>): Promise<void> {
    if ('skip' in task) return;
    let inputs: RehearsalInputs | null = null;
    let status: RehearsalStatus = 'FAILED';
    let reason = 'The rehearsal could not finish. Nothing was submitted.';
    let fields: StoredFieldReport[] = [];
    let shot: string | null = null;
    let submitted = false;
    let fingerprint: string | null = null;
    try {
      inputs = await this.deps.loadInputs(task);
      // The user's choice is re-checked when the run starts: switching back to manual stops a queued submit.
      // An approved submit needs a mode that allows approvals; an autopilot submit needs Autonomous.
      const submitAllowed = task.mode === 'SUBMIT' && (task.approvedFingerprint
        ? await this.userAllowsApprovedSubmit(task.userId, task.tenantId) : await this.userAllowsSubmit(task.userId, task.tenantId));
      const run = await runPrefillRehearsal({
        userId: task.userId, sessionId: task.sessionId, jobUrl: task.formUrl,
        // Consent is re-checked here: a run that waited past the 30-minute window is blocked, not executed.
        consent: { userId: task.userId, sessionId: task.sessionId, scope: PREFILL_CONSENT_SCOPE, consentedAt: task.consentedAt },
        facts: inputs.facts, materials: inputs.materials, enabledAdapters: this.deps.enabledAdapters(),
        flags: this.flags(), answers: inputs.answers ?? [], mode: task.mode,
        humanChallengeWaitMs: this.deps.humanChallengeWaitMs ?? 0,
        isPublicUrl: this.deps.isPublicUrl, mapFields: this.deps.mapFields ?? undefined, draftAnswers: inputs.draftAnswers, chooseStep: inputs.chooseStep,
        submitConsent: submitAllowed && task.submitConsentedAt
          ? { userId: task.userId, sessionId: task.sessionId, scope: SUBMIT_CONSENT_SCOPE, consentedAt: task.submitConsentedAt } : null,
        approvedFingerprint: task.approvedFingerprint,
      }, this.deps.openSession);
      status = run.status; reason = run.reason; submitted = run.submitted; fingerprint = run.planFingerprint;
      fields = run.fields.map((field) => ({ label: field.label, kind: field.kind, required: field.required, status: field.status, filled: field.filled,
        verified: field.verified, locatedByAi: field.locatedByAi, draftedByAi: field.draftedByAi, source: field.source ?? null, reason: field.reason,
        question: field.question,
        ...(field.status === 'NEEDS_USER_INPUT' ? { options: field.options } : {}) }));
      if (run.screenshot && run.screenshot.length <= MAX_SCREENSHOT_BYTES) shot = Buffer.from(run.screenshot).toString('base64');
    } catch {
      // loadInputs can fail when the profile was unpinned or a CV was deleted; report it without detail.
      reason = 'Your profile or approved files changed before the rehearsal started. Try again.';
    } finally {
      await inputs?.cleanup?.().catch(() => undefined);
    }
    const now = this.now().toISOString();
    await this.database.execute(`UPDATE prefill_rehearsals SET status=$1,reason=$2,report_json=$3,screenshot_base64=$4,submitted=$5,plan_fingerprint=$6,lease_until=NULL,
      updated_at=$7,completed_at=$7 WHERE id=$8 AND status='RUNNING'`,
      [status, reason, JSON.stringify(fields), shot, submitted && status === 'SUBMITTED' ? 1 : 0, fingerprint, now, task.id]);
  }

  private async expireScreenshots(): Promise<void> {
    const cutoff = new Date(this.now().getTime() - SCREENSHOT_RETENTION_MS).toISOString();
    await this.database.execute('UPDATE prefill_rehearsals SET screenshot_base64=NULL WHERE screenshot_base64 IS NOT NULL AND completed_at<$1', [cutoff]);
  }
}
