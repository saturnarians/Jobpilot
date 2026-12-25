/**
 * The hands-off pipeline (docs/features/pipeline.md). For saved searches the user opted in:
 *
 *   QUEUED  --auto-prepare-->  PREPARING  --(page read)-->  READY  --auto-fill-->  form filled, waiting for review
 *                                                                              (--auto-submit--> submitted)
 *
 * Each step is capped per user per UTC day, best score first. Filling queues the same prefill rehearsal a user can
 * start by hand. A search with auto-submit asks for a submit run instead, which still passes every autopilot gate
 * (docs/features/autopilot.md) or falls back to a fill that waits for the user. Plan limits still apply.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { agentAllowedSql, recordAgentRun } from '../../agents/src/agent-service.ts';
import type { ScoringService } from './scoring-service.ts';

export interface PipelineCaps { preparePerDay: number; fillPerDay: number; submitPerDay: number }

export interface PipelineDeps {
  scoring: Pick<ScoringService, 'markPreparing' | 'counts' | 'placeMatches'>;
  /** Starts page extraction; same as the user's Prepare button. */
  prepare(userId: string, tenantId: string, sourceUrl: string, idempotencyKey: string): Promise<{ sessionId: string }>;
  /**
   * Queues a fill rehearsal with the chosen profile, or with `submit` a submit run when every submit gate allows it
   * (`submitted` says which). Resolves the run id, or a reason it cannot run.
   * UNSUPPORTED: not a portal this server can fill. PLAN_LIMIT: monthly form fills used up. NO_PROFILE: profile gone. ERROR: session gone.
   */
  fill(input: { userId: string; tenantId: string; sessionId: string; profileId: string; idempotencyKey: string; submit: boolean }):
    Promise<{ prefillId: string; submitted: boolean } | { reason: 'UNSUPPORTED' | 'PLAN_LIMIT' | 'NO_PROFILE' | 'ERROR' }>;
  caps: PipelineCaps;
  now?: () => Date;
}

export interface AdvanceResult { prepared: number; fillsRequested: number; submitsRequested: number; skipped: number; stoppedBecause: 'PREPARE_CAP' | 'FILL_CAP' | 'PLAN_LIMIT' | null }

export class PipelineService {
  private readonly database: DatabasePort;
  private readonly deps: PipelineDeps;

  constructor(database: DatabasePort, deps: PipelineDeps) {
    this.database = database;
    this.deps = deps;
  }

  private now(): Date { return this.deps.now ? this.deps.now() : new Date(); }
  private dayStart(): string { return `${this.now().toISOString().slice(0, 10)}T00:00:00`; }

  /**
   * Users with work the pipeline could do now (for the worker), least recently advanced first. Users at a daily or plan
   * limit stay in this list, so a small limit would let them hide everyone after them.
   * shortcut: up to 1000 users per tick, a few queries each; leave out users at their limit before growing past that.
   */
  async usersWithWork(limit = 1000): Promise<Array<{ userId: string; tenantId: string }>> {
    return this.database.query(`SELECT q.user_id AS "userId", q.tenant_id AS "tenantId"
      FROM application_queue q JOIN saved_searches s ON s.id = q.saved_search_id AND s.active = 1
      JOIN users u ON u.id = q.user_id AND u.suspended_at IS NULL
      WHERE (q.status = 'QUEUED' AND s.auto_prepare = 1 AND ${agentAllowedSql('preparer', 'q.user_id')}) OR (q.status = 'PREPARING')
        OR (q.status = 'READY' AND s.auto_fill = 1 AND q.fill_state IS NULL AND ${agentAllowedSql('filler', 'q.user_id')})
      GROUP BY q.user_id, q.tenant_id ORDER BY MAX(q.updated_at) ASC LIMIT $1`, [limit]);
  }

  async preparedToday(userId: string, tenantId: string): Promise<number> {
    const row = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM application_queue
      WHERE user_id = $1 AND tenant_id = $2 AND prepared_at >= $3`, [userId, tenantId, this.dayStart()]);
    return Number(row?.count ?? 0);
  }

  async fillsToday(userId: string, tenantId: string): Promise<number> {
    const row = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM application_queue
      WHERE user_id = $1 AND tenant_id = $2 AND fill_requested_at >= $3 AND fill_state = 'REQUESTED'`, [userId, tenantId, this.dayStart()]);
    return Number(row?.count ?? 0);
  }

  /** Submit runs JobPilot started on its own today (approved submits from a review are the user's, so they do not count). */
  async submitsToday(userId: string, tenantId: string): Promise<number> {
    const row = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM prefill_rehearsals
      WHERE user_id = $1 AND tenant_id = $2 AND mode = 'SUBMIT' AND approved_from IS NULL AND created_at >= $3`, [userId, tenantId, this.dayStart()]);
    return Number(row?.count ?? 0);
  }

  /** Moves one user's opted-in queue forward as far as today's caps allow. Safe to call repeatedly. */
  async advance(userId: string, tenantId: string): Promise<AdvanceResult> {
    const result: AdvanceResult = { prepared: 0, fillsRequested: 0, submitsRequested: 0, skipped: 0, stoppedBecause: null };
    await this.deps.scoring.counts(userId, tenantId); // syncs PREPARING items with their extraction sessions

    // 1. Prepare: QUEUED items from searches with auto-prepare, best first.
    let prepareLeft = this.deps.caps.preparePerDay - await this.preparedToday(userId, tenantId);
    const toPrepare = await this.database.query<{ jobId: string; applyUrl: string | null; sourceUrl: string | null }>(`SELECT q.job_id AS "jobId", j.apply_url AS "applyUrl", j.source_url AS "sourceUrl"
      FROM application_queue q JOIN saved_searches s ON s.id = q.saved_search_id AND s.active = 1 AND s.auto_prepare = 1 JOIN jobs j ON j.id = q.job_id
      WHERE q.user_id = $1 AND q.tenant_id = $2 AND q.status = 'QUEUED' AND ${agentAllowedSql('preparer', 'q.user_id')} ORDER BY q.score DESC, q.created_at ASC LIMIT 50`, [userId, tenantId]);
    for (const item of toPrepare) {
      if (prepareLeft <= 0) { result.stoppedBecause = 'PREPARE_CAP'; break; }
      const url = item.applyUrl ?? item.sourceUrl;
      if (!url) { result.skipped++; continue; }
      try {
        const { sessionId } = await this.deps.prepare(userId, tenantId, url, `queue:${item.jobId}:auto`);
        await this.deps.scoring.markPreparing(userId, tenantId, item.jobId, sessionId, 'PIPELINE');
        result.prepared++; prepareLeft--;
      } catch {
        // A URL the extractor refuses (not public HTTPS, blocked host) fails this item only.
        await this.database.execute(`UPDATE application_queue SET status = 'FAILED', error_code = 'PREPARE_REJECTED', updated_at = $1
          WHERE user_id = $2 AND tenant_id = $3 AND job_id = $4 AND status = 'QUEUED'`, [this.now().toISOString(), userId, tenantId, item.jobId]);
        result.skipped++;
      }
    }

    if (result.prepared) await recordAgentRun(this.database, 'preparer', userId, `Started preparing ${result.prepared} job${result.prepared === 1 ? '' : 's'}`);

    // 2. Fill: READY items from searches with auto-fill that have not been tried yet.
    let fillLeft = this.deps.caps.fillPerDay - await this.fillsToday(userId, tenantId);
    let submitLeft = this.deps.caps.submitPerDay - await this.submitsToday(userId, tenantId);
    const toFill = await this.database.query<{ jobId: string; sessionId: string; profileId: string | null; autoSubmit: number;
      location: string | null; workMode: string | null; searchLocation: string | null; searchMode: string }>(`SELECT q.job_id AS "jobId", q.session_id AS "sessionId",
        s.candidate_profile_id AS "profileId", s.auto_submit AS "autoSubmit", j.location, j.work_mode AS "workMode", s.location AS "searchLocation",
        CASE WHEN s.local_only = 1 THEN 'LOCAL' ELSE s.work_mode END AS "searchMode"
      FROM application_queue q JOIN saved_searches s ON s.id = q.saved_search_id AND s.active = 1 AND s.auto_fill = 1 JOIN jobs j ON j.id = q.job_id
      WHERE q.user_id = $1 AND q.tenant_id = $2 AND q.status = 'READY' AND q.fill_state IS NULL AND q.session_id IS NOT NULL AND ${agentAllowedSql('filler', 'q.user_id')}
      ORDER BY q.score DESC, q.created_at ASC LIMIT 50`, [userId, tenantId]);
    // Submitting on its own needs a job that is clearly open where the user looks; any other is filled and waits for them.
    const places = toFill.some((item) => item.autoSubmit) ? await this.deps.scoring.placeMatches(userId, tenantId, toFill) : [];
    for (const [index, item] of toFill.entries()) {
      if (fillLeft <= 0) { result.stoppedBecause = result.stoppedBecause ?? 'FILL_CAP'; break; }
      const now = this.now().toISOString();
      const outcome = item.profileId
        ? await this.deps.fill({ userId, tenantId, sessionId: item.sessionId, profileId: item.profileId, idempotencyKey: `queue:${item.jobId}:fill`,
            submit: Boolean(item.autoSubmit) && places[index] === 'YES' && submitLeft > 0 })
            .catch(() => ({ reason: 'ERROR' as const }))
        : { reason: 'NO_PROFILE' as const };
      if ('prefillId' in outcome) {
        await this.setFill(userId, tenantId, item.jobId, 'REQUESTED', outcome.prefillId, now);
        result.fillsRequested++; fillLeft--;
        if (outcome.submitted) { result.submitsRequested++; submitLeft--; }
        continue;
      }
      if (outcome.reason === 'PLAN_LIMIT') { result.stoppedBecause = 'PLAN_LIMIT'; break; } // retried next month or after an upgrade
      await this.setFill(userId, tenantId, item.jobId, outcome.reason, null, now);
      result.skipped++;
    }
    if (result.fillsRequested) await recordAgentRun(this.database, 'filler', userId, `Started ${result.fillsRequested} form fill${result.fillsRequested === 1 ? '' : 's'}`
      + (result.submitsRequested ? `, ${result.submitsRequested} to submit` : ''));
    return result;
  }

  private async setFill(userId: string, tenantId: string, jobId: string, state: string, prefillId: string | null, now: string): Promise<void> {
    await this.database.execute(`UPDATE application_queue SET fill_state = $1, prefill_id = $2, fill_requested_at = $3, updated_at = $3
      WHERE user_id = $4 AND tenant_id = $5 AND job_id = $6`, [state, prefillId, now, userId, tenantId, jobId]);
  }
}

export function readCap(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`${name} must be a whole number from 0 to ${max}.`);
  return value;
}
