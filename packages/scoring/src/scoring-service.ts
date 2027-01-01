/**
 * Saved searches, scoring passes, recommendations and the application queue (docs/features/recommendations.md).
 *
 * A pass, for one user:
 *   1. Candidates: recent jobs matching each active saved search (duplicates across sources already removed).
 *   2. Reuse any stored score whose profile and job hashes still match.
 *   3. Rules-score the rest (free). The best of them get an AI 1-10 score, within the per-user daily cap and the
 *      process-wide call budget. The others keep a rules-only estimate.
 *   4. Queue jobs scoring at or above the search's minimum. With AI configured, only AI-scored jobs are queued,
 *      so an estimate never puts a job in front of you.
 */
import { agentAllowedSql } from '../../agents/src/agent-service.ts';
import { readTenantFairShare, recordTurn } from '../../persistence/src/fair-turns.ts';
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { COMPANY_COLUMNS, COMPANY_JOIN, type ApiPersistence } from '../../persistence/src/api-persistence.ts';
import { PLACE_KEY, placeKeys } from '../../persistence/src/place-filter.ts';
import { homePlaces, matchPlace, modeFits, wantedPlaces, type Place, type PlaceMatch } from '../../matching/src/places.ts';
import type { ResumeService } from '../../resume/src/resume-service.ts';
import { aiFor, GenerationUnavailableError, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { askFit, buildFitRequest, buildScoringProfile, jobHash, parseFit, rulesScore, rulesToTen, type ScorableJob, type ScoringProfile } from './scoring.ts';
import { NO_ANSWER_CACHE, type AnswerCachePort } from '../../generation/src/answer-cache.ts';

/** LOCAL: every arrangement except remote. */
export type WorkMode = '' | 'REMOTE' | 'HYBRID' | 'ONSITE' | 'LOCAL';
export interface SavedSearch {
  id: string; name: string; query: string; location: string; workMode: WorkMode; minScore: number; active: boolean; lastRunAt: string | null; createdAt: string; updatedAt: string;
  /** Pipeline opt-ins (docs/features/pipeline.md). */
  autoPrepare: boolean; autoFill: boolean; autoSubmit: boolean; candidateProfileId: string | null;
  /** Pay floor per year in payCurrency; jobs with no stated pay are kept unless includeUnstatedPay is false. */
  minPay: number | null; payCurrency: string | null; includeUnstatedPay: boolean;
  /** Words that hide a job when found in its title or company. */
  exclude: string[];
}
export interface AutomationInput { autoPrepare?: unknown; autoFill?: unknown; autoSubmit?: unknown; candidateProfileId?: unknown; consent?: unknown }

/** What the user agrees to when turning each pipeline step on. Shown verbatim in the UI; the version is stored. */
export const PIPELINE_CONSENT_VERSION = 'pipeline-2';
export const PIPELINE_CONSENT = {
  prepare: 'I agree that JobPilot may automatically retrieve and extract the public job pages of jobs this search adds to my queue, for my review.',
  fill: 'I agree that JobPilot may automatically fill, but never submit, supported application forms for these jobs with the confirmed facts in the profile I chose.',
  submit: 'I agree that JobPilot may submit those filled forms for me, without showing them to me first, when every required field is filled and checked, up to the daily limit. Forms that need my input still wait for me.',
} as const;
export interface SavedSearchInput { name?: unknown; query?: unknown; location?: unknown; workMode?: unknown; minScore?: unknown; active?: unknown;
  minPay?: unknown; payCurrency?: unknown; includeUnstatedPay?: unknown; exclude?: unknown }
export type QueueStatus = 'QUEUED' | 'PREPARING' | 'READY' | 'APPROVED' | 'DISMISSED' | 'FAILED';
interface QueueRow {
  id: string; status: QueueStatus; score: number; sessionId: string | null; errorCode: string | null; createdAt: string; updatedAt: string;
  preparedBy: 'USER' | 'PIPELINE' | null; fillState: string | null; fillStatus: string | null; jobId: string; title: string; company: string;
  location: string | null; workMode: string | null; applyUrl: string | null; sourceUrl: string | null; attribution: string | null; searchName: string | null; searchLocation: string | null;
}
/** Why a searching user got no matches recently, so the dashboard can say what to change (docs/features/recommendations.md#no-matches). */
export type NoMatchReason =
  | { reason: 'NO_CV' }
  | { reason: 'FEW_RESULTS'; found: number }
  | { reason: 'BELOW_MINIMUM'; best: number; minimum: number };
export interface PassOptions { minScore?: number; candidateLimit?: number; aiPerPass?: number; searchIds?: string[] }
/** aiReused: AI scores answered from the answer cache (no call, no budget); they are counted in aiScored too. */
export interface PassResult { searches: number; candidates: number; reused: number; rulesScored: number; aiScored: number; aiReused: number; queued: number; aiStoppedBecause: string | null }

export interface Recommendation {
  id: string; title: string; company: string; location: string | null; workMode: string | null; applyUrl: string | null; sourceUrl: string | null;
  postedAt: string | null; attribution: string | null; sourceName: string; companyLogo: string | null; companyEmployees: number | null; companyEmployeesYear: number | null;
  score: number; method: 'AI' | 'RULES'; model: string | null;
  reasons: string[]; missing: string[]; scoredAt: string; queueStatus: QueueStatus | null;
  /** True when the posting does not say whether the job is open where the user looks. */
  placeUnclear: boolean;
}

export class ScoringError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'LIMIT';
  constructor(code: 'VALIDATION' | 'NOT_FOUND' | 'LIMIT', message: string) { super(message); this.code = code; this.name = 'ScoringError'; }
}

const MAX_SEARCHES = 10;
const RULES_FLOOR_FOR_AI = 25; // Below this a job shares almost nothing with the profile; not worth an AI call.

export interface ScoringDeps {
  persistence: Pick<ApiPersistence, 'listJobs' | 'listProfileFacts'>;
  resumes: Pick<ResumeService, 'get'>;
  /** Null when no model is configured: rules-only scores, labelled as estimates. */
  generation: GeneratorConfig | null;
  /** AI fit scores per user per UTC day (JOBPILOT_AI_SCORES_PER_USER_PER_DAY). */
  aiPerUserPerDay: number;
  /**
   * The country assumed when a resume gives none (JOBPILOT_DEFAULT_COUNTRY, ISO code; JobPilot launches in Nigeria).
   * Null: no limit for such users. A resume's own country always wins.
   */
  defaultCountry?: string | null;
  /** Remembered fit answers (answer-cache.ts): the same profile and job text to the same model is not asked twice. */
  answerCache?: AnswerCachePort;
  now?: () => Date;
}

export class ScoringService {
  private readonly database: DatabasePort;
  private readonly deps: ScoringDeps;

  constructor(database: DatabasePort, deps: ScoringDeps) {
    this.database = database;
    this.deps = deps;
  }

  private now(): Date { return this.deps.now ? this.deps.now() : new Date(); }

  // ---- Saved searches ---------------------------------------------------------------------------------------

  async listSearches(userId: string, tenantId: string): Promise<SavedSearch[]> {
    const rows = await this.database.query<Omit<SavedSearch, 'active' | 'autoPrepare' | 'autoFill' | 'autoSubmit' | 'includeUnstatedPay' | 'exclude'>
      & { active: number; autoPrepare: number; autoFill: number; autoSubmit: number; includeUnstatedPay: number; excludeJson: string }>(`SELECT id, name, query, location, CASE WHEN local_only = 1 THEN 'LOCAL' ELSE work_mode END AS "workMode", min_score AS "minScore",
      active, auto_prepare AS "autoPrepare", auto_fill AS "autoFill", auto_submit AS "autoSubmit", candidate_profile_id AS "candidateProfileId",
      min_pay AS "minPay", pay_currency AS "payCurrency", include_unstated_pay AS "includeUnstatedPay", exclude_json AS "excludeJson", last_run_at AS "lastRunAt", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM saved_searches WHERE user_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`, [userId, tenantId]);
    return rows.map(({ excludeJson, ...row }) => ({ ...row, active: Boolean(row.active), autoPrepare: Boolean(row.autoPrepare), autoFill: Boolean(row.autoFill), autoSubmit: Boolean(row.autoSubmit),
      includeUnstatedPay: Boolean(row.includeUnstatedPay), exclude: JSON.parse(excludeJson || '[]') as string[] }));
  }

  async createSearch(userId: string, tenantId: string, input: SavedSearchInput): Promise<SavedSearch> {
    const values = validateSearch(input, true);
    const now = this.now().toISOString();
    const id = randomUUID();
    await this.database.transaction(async (tx) => {
      const count = await tx.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM saved_searches WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
      if (Number(count?.count ?? 0) >= MAX_SEARCHES) throw new ScoringError('LIMIT', `You can keep up to ${MAX_SEARCHES} saved searches.`);
      await tx.execute(`INSERT INTO saved_searches (id, user_id, tenant_id, name, query, location, work_mode, min_score, active, created_at, updated_at,
          min_pay, pay_currency, include_unstated_pay, exclude_json, local_only)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12, $13, $14, $15)`,
        [id, userId, tenantId, values.name, values.query ?? '', values.location ?? '', storedMode(values.workMode ?? ''), values.minScore ?? 7, values.active === false ? 0 : 1, now,
          values.minPay ?? null, values.payCurrency ?? null, values.includeUnstatedPay === false ? 0 : 1, JSON.stringify(values.exclude ?? []), values.workMode === 'LOCAL' ? 1 : 0]);
    });
    return (await this.listSearches(userId, tenantId)).find((search) => search.id === id)!;
  }

  async updateSearch(userId: string, tenantId: string, id: string, input: SavedSearchInput): Promise<SavedSearch> {
    const values = validateSearch(input, false);
    const current = (await this.listSearches(userId, tenantId)).find((search) => search.id === id);
    if (!current) throw new ScoringError('NOT_FOUND', 'Saved search not found.');
    const next = { ...current, ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) } as SavedSearch;
    if (next.minPay !== null && !next.payCurrency) throw new ScoringError('VALIDATION', 'A minimum pay needs a currency.');
    await this.database.execute(`UPDATE saved_searches SET name = $1, query = $2, location = $3, work_mode = $4, min_score = $5, active = $6, updated_at = $7,
        min_pay = $11, pay_currency = $12, include_unstated_pay = $13, exclude_json = $14, local_only = $15
      WHERE id = $8 AND user_id = $9 AND tenant_id = $10`,
      [next.name, next.query, next.location, storedMode(next.workMode), next.minScore, next.active ? 1 : 0, this.now().toISOString(), id, userId, tenantId,
        next.minPay, next.payCurrency, next.includeUnstatedPay ? 1 : 0, JSON.stringify(next.exclude), next.workMode === 'LOCAL' ? 1 : 0]);
    return { ...next, updatedAt: this.now().toISOString() };
  }

  /**
   * Turns the pipeline steps on or off for one search. Turning a step on needs `consent: { version, prepare?: true, fill?: true, submit?: true }`
   * matching PIPELINE_CONSENT; auto-fill also needs auto-prepare and a candidate profile owned by the user; auto-submit needs auto-fill.
   * Turning a step off clears its consent.
   */
  async setAutomation(userId: string, tenantId: string, id: string, input: AutomationInput,
    ownsProfile: (profileId: string) => Promise<boolean>): Promise<SavedSearch> {
    const current = (await this.listSearches(userId, tenantId)).find((search) => search.id === id);
    if (!current) throw new ScoringError('NOT_FOUND', 'Saved search not found.');
    const flag = (value: unknown, field: string, fallback: boolean) => {
      if (value === undefined) return fallback;
      if (typeof value !== 'boolean') throw new ScoringError('VALIDATION', `${field} must be true or false.`);
      return value;
    };
    const autoPrepare = flag(input.autoPrepare, 'autoPrepare', current.autoPrepare);
    const autoFill = flag(input.autoFill, 'autoFill', current.autoFill) && autoPrepare;
    if (input.autoFill === true && !autoPrepare) throw new ScoringError('VALIDATION', 'Automatic form filling needs automatic preparation on too.');
    const autoSubmit = flag(input.autoSubmit, 'autoSubmit', current.autoSubmit) && autoFill;
    if (input.autoSubmit === true && !autoFill) throw new ScoringError('VALIDATION', 'Automatic submitting needs automatic form filling on too.');
    let profileId = current.candidateProfileId;
    if (input.candidateProfileId !== undefined) {
      if (input.candidateProfileId !== null && (typeof input.candidateProfileId !== 'string' || !await ownsProfile(input.candidateProfileId))) {
        throw new ScoringError('VALIDATION', 'Choose one of your candidate profiles.');
      }
      profileId = input.candidateProfileId as string | null;
    }
    if (autoFill && !profileId) throw new ScoringError('VALIDATION', 'Choose the candidate profile whose facts fill the forms.');
    const consent = (input.consent ?? {}) as Record<string, unknown>;
    const newlyPrepare = autoPrepare && !current.autoPrepare;
    const newlyFill = autoFill && !current.autoFill;
    const newlySubmit = autoSubmit && !current.autoSubmit;
    if ((newlyPrepare || newlyFill || newlySubmit) && consent.version !== PIPELINE_CONSENT_VERSION) throw new ScoringError('VALIDATION', 'Confirm the automation consent first.');
    if (newlyPrepare && consent.prepare !== true) throw new ScoringError('VALIDATION', 'Confirm that JobPilot may prepare matches automatically.');
    if (newlyFill && consent.fill !== true) throw new ScoringError('VALIDATION', 'Confirm that JobPilot may fill forms automatically.');
    if (newlySubmit && consent.submit !== true) throw new ScoringError('VALIDATION', 'Confirm that JobPilot may submit applications automatically.');
    const now = this.now().toISOString();
    await this.database.execute(`UPDATE saved_searches SET auto_prepare = $1,
        auto_prepare_consented_at = CASE WHEN $1 = 0 THEN NULL WHEN $2 = 1 THEN $3 ELSE auto_prepare_consented_at END,
        auto_fill = $4, auto_fill_consented_at = CASE WHEN $4 = 0 THEN NULL WHEN $5 = 1 THEN $3 ELSE auto_fill_consented_at END,
        auto_submit = $11, auto_submit_consented_at = CASE WHEN $11 = 0 THEN NULL WHEN $12 = 1 THEN $3 ELSE auto_submit_consented_at END,
        auto_consent_version = CASE WHEN $1 = 0 THEN NULL WHEN ($2 = 1 OR $5 = 1 OR $12 = 1) THEN $6 ELSE auto_consent_version END,
        candidate_profile_id = $7, updated_at = $3
      WHERE id = $8 AND user_id = $9 AND tenant_id = $10`,
      [autoPrepare ? 1 : 0, newlyPrepare ? 1 : 0, now, autoFill ? 1 : 0, newlyFill ? 1 : 0, PIPELINE_CONSENT_VERSION, profileId, id, userId, tenantId,
        autoSubmit ? 1 : 0, newlySubmit ? 1 : 0]);
    return (await this.listSearches(userId, tenantId)).find((search) => search.id === id)!;
  }

  async deleteSearch(userId: string, tenantId: string, id: string): Promise<void> {
    const result = await this.database.queryOne<{ id: string }>('SELECT id FROM saved_searches WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [id, userId, tenantId]);
    if (!result) throw new ScoringError('NOT_FOUND', 'Saved search not found.');
    await this.database.execute('DELETE FROM saved_searches WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [id, userId, tenantId]);
  }

  /** Users with an active search not run within `intervalMs` (for the worker). */
  async usersDue(intervalMs: number, limit = 50): Promise<Array<{ userId: string; tenantId: string }>> {
    const cutoff = new Date(this.now().getTime() - intervalMs).toISOString();
    return this.database.query(`SELECT s.user_id AS "userId", s.tenant_id AS "tenantId" FROM saved_searches s JOIN users u ON u.id = s.user_id AND u.suspended_at IS NULL
      WHERE s.active = 1 AND ${agentAllowedSql('scorer', 's.user_id')} GROUP BY s.user_id, s.tenant_id HAVING MIN(COALESCE(s.last_run_at, '')) < $1 ORDER BY MIN(COALESCE(s.last_run_at, '')) ASC LIMIT $2`, [cutoff, limit]);
  }

  /**
   * Claims the next user due for scoring, for `owner`, until `leaseMs` from now (docs/operations/orchestration.md).
   * Durable, so two worker processes (or lanes) never score the same user at once, and a crashed process's users
   * come back when the lease ends. Tenants under their fair share go first, then the longest-waiting user.
   */
  async claimDue(owner: string, intervalMs: number, leaseMs: number, fairShare = readTenantFairShare()): Promise<{ userId: string; tenantId: string } | null> {
    const now = this.now();
    const nowIso = now.toISOString();
    const cutoff = new Date(now.getTime() - intervalMs).toISOString();
    return this.database.transaction(async (tx) => {
      await tx.execute('DELETE FROM scoring_claims WHERE lease_until <= $1', [nowIso]);
      const row = await tx.queryOne<{ userId: string; tenantId: string }>(`WITH due AS (
          SELECT s.user_id, s.tenant_id, MIN(COALESCE(s.last_run_at, '')) AS first FROM saved_searches s JOIN users u ON u.id = s.user_id AND u.suspended_at IS NULL
          WHERE s.active = 1 AND ${agentAllowedSql('scorer', 's.user_id')} AND NOT EXISTS (SELECT 1 FROM scoring_claims c WHERE c.user_id = s.user_id)
          GROUP BY s.user_id, s.tenant_id HAVING MIN(COALESCE(s.last_run_at, '')) < $1),
        t AS (SELECT tenant_id, COUNT(*) AS running FROM scoring_claims GROUP BY tenant_id)
        SELECT d.user_id AS "userId", d.tenant_id AS "tenantId" FROM due d LEFT JOIN t ON t.tenant_id = d.tenant_id
        ORDER BY COALESCE(t.running, 0) >= $2, COALESCE(t.running, 0), d.first LIMIT 1`, [cutoff, fairShare]);
      if (!row) return null;
      await tx.execute('INSERT INTO scoring_claims (user_id, tenant_id, owner, lease_until) VALUES ($1, $2, $3, $4)',
        [row.userId, row.tenantId, owner, new Date(now.getTime() + leaseMs).toISOString()]);
      await recordTurn(tx, 'scoring', row.userId, row.tenantId, nowIso);
      return row;
    });
  }

  /** Ends a claim: at once after a pass, or keeps it until `retryAfterMs` from now after a failure (no hot retry loop). */
  async releaseClaim(userId: string, owner: string, retryAfterMs = 0): Promise<void> {
    if (retryAfterMs > 0) await this.database.execute('UPDATE scoring_claims SET lease_until = $1 WHERE user_id = $2 AND owner = $3', [new Date(this.now().getTime() + retryAfterMs).toISOString(), userId, owner]);
    else await this.database.execute('DELETE FROM scoring_claims WHERE user_id = $1 AND owner = $2', [userId, owner]);
  }

  // ---- Scoring pass -----------------------------------------------------------------------------------------

  async runPass(userId: string, tenantId: string, options: PassOptions = {}): Promise<PassResult> {
    const active = (await this.listSearches(userId, tenantId)).filter((search) => search.active);
    const searches = active.filter((search) => !options.searchIds || options.searchIds.includes(search.id));
    const result: PassResult = { searches: searches.length, candidates: 0, reused: 0, rulesScored: 0, aiScored: 0, aiReused: 0, queued: 0, aiStoppedBecause: null };
    if (!searches.length) return result;

    const resume = (await this.deps.resumes.get(userId, tenantId))?.resume;
    const facts = await this.deps.persistence.listProfileFacts(userId, tenantId) as Array<{ key: string; value: string }>;
    const profile = buildScoringProfile(resume, facts, active.map((search) => search.query)); // all active searches, as profileFor
    // An empty CV gives nothing to judge fit on: the search alone would rank every result the same. The dashboard
    // explains this and asks for a CV (docs/features/recommendations.md#no-matches).
    if (!profile.titles.length && !profile.skills.length) {
      result.aiStoppedBecause = 'PROFILE_EMPTY';
      // Nothing to judge fit against yet; the dashboard asks for a resume. Still counts as a run, so the worker
      // moves on to other users instead of retrying this one every time.
      await this.database.execute(`UPDATE saved_searches SET last_run_at = $1 WHERE user_id = $2 AND tenant_id = $3 AND active = 1`, [this.now().toISOString(), userId, tenantId]);
      return result;
    }

    // 1. Candidates, each tied to the most permissive search that found it.
    const home = this.#homeFrom(resume?.basics?.location);
    const candidates = new Map<string, { job: ScorableJob; search: SavedSearch }>();
    for (const search of searches) {
      const { rows } = await this.deps.persistence.listJobs({ query: search.query, location: search.location, home, unclearPlaces: true, workMode: search.workMode,
        minPayYearly: search.minPay, payCurrency: search.payCurrency, includeUnstatedPay: search.includeUnstatedPay, exclude: search.exclude,
        limit: Math.min(5000, options.candidateLimit ?? 1500), offset: 0 });
      for (const row of rows as unknown as ScorableJob[]) {
        const existing = candidates.get(row.id);
        if (!existing || existing.search.minScore > search.minScore) candidates.set(row.id, { job: row, search });
      }
    }
    result.candidates = candidates.size;

    // 2-3. Reuse valid scores; AI for the most promising within both caps; rules estimates for the rest.
    const fresh = await this.scoreAndStore(userId, tenantId, profile, [...candidates.values()].map(({ job }) => job), options.aiPerPass ?? 25, result);
    const ai = await aiFor(this.deps.generation, userId);

    // 4. Queue what clears the bar (never twice; dismissed jobs stay dismissed).
    const now = this.now().toISOString();
    for (const [jobId, score] of fresh) {
      const { search } = candidates.get(jobId)!;
      const bar = options.minScore ?? search.minScore;
      if (score.score < bar || (ai && score.method !== 'AI')) continue;
      const inserted = await this.database.execute(`INSERT INTO application_queue (id, user_id, tenant_id, job_id, saved_search_id, status, score, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, 'QUEUED', $6, $7, $7) ON CONFLICT (user_id, tenant_id, job_id) DO NOTHING`,
        [randomUUID(), userId, tenantId, jobId, search.id, score.score, now]);
      if (inserted.changes > 0) result.queued++;
    }
    await this.database.execute(`UPDATE saved_searches SET last_run_at = $1 WHERE user_id = $2 AND tenant_id = $3 AND active = 1`, [now, userId, tenantId]);
    return result;
  }


  /**
   * Scores jobs for one user and stores the results: valid stored scores are reused; the most promising of the
   * rest get an AI score within the per-user daily cap, the process-wide budget and `aiPerPass`; others get a
   * rules estimate. Counters are added to `result`.
   */
  private async scoreAndStore(userId: string, tenantId: string, profile: ScoringProfile, jobs: ScorableJob[], aiPerPass: number,
    result: Pick<PassResult, 'reused' | 'rulesScored' | 'aiScored' | 'aiStoppedBecause'> & { aiReused?: number }): Promise<Map<string, { score: number; method: 'AI' | 'RULES' }>> {
    // Stored scores that are still valid.
    const stored = new Map((await this.database.query<{ jobId: string; score: number; method: string; rulesScore: number; profileHash: string; jobHash: string }>(
      `SELECT job_id AS "jobId", score, method, rules_score AS "rulesScore", profile_hash AS "profileHash", job_hash AS "jobHash"
       FROM job_scores WHERE user_id = $1 AND tenant_id = $2`, [userId, tenantId])).map((row) => [row.jobId, row]));
    // This user's own key when they saved one, else the platform's model (docs/features/own-ai-key.md).
    const ai = await aiFor(this.deps.generation, userId);
    const fresh = new Map<string, { score: number; method: 'AI' | 'RULES' }>();
    const toScore: Array<{ job: ScorableJob; hash: string; rules: number }> = [];
    for (const job of jobs) {
      const hash = jobHash(job);
      const previous = stored.get(job.id);
      const stillValid = previous && previous.profileHash === profile.hash && previous.jobHash === hash
        && (previous.method === 'AI' || !ai || previous.rulesScore < RULES_FLOOR_FOR_AI);
      if (stillValid) { fresh.set(job.id, { score: previous.score, method: previous.method as 'AI' | 'RULES' }); result.reused++; continue; }
      toScore.push({ job, hash, rules: rulesScore(profile, job).score });
    }

    // AI for the most promising, within both caps; rules estimates for the rest.
    toScore.sort((a, b) => b.rules - a.rules);
    let aiLeft = ai ? Math.max(0, Math.min(aiPerPass, this.deps.aiPerUserPerDay - await this.aiScoresToday(userId, tenantId))) : 0;
    if (ai && aiLeft === 0) result.aiStoppedBecause = 'DAILY_CAP';
    for (const item of toScore) {
      let saved: { score: number; method: 'AI' | 'RULES'; model: string | null; reasons: string[]; missing: string[] } | null = null;
      if (ai && aiLeft > 0 && item.rules >= RULES_FLOOR_FOR_AI && !result.aiStoppedBecause) {
        const request = buildFitRequest(profile, item.job);
        try {
          // A remembered answer for the same question costs no call and no budget (answer-cache.ts).
          const { text, from } = await (this.deps.answerCache ?? NO_ANSWER_CACHE).answer({ request, model: ai.generator.model, userId, check: (answer: string) => { parseFit(answer); },
            ask: async () => {
              const decision = await ai.budget.consume({ purpose: 'SCORING', userId });
              // USER_SHARE: this user's share of today's AI calls is used (drafting counts too); GLOBAL_BUDGET: everyone's is.
              if (decision !== 'OK') { result.aiStoppedBecause = decision === 'USER_LIMIT' ? 'USER_SHARE' : 'GLOBAL_BUDGET'; return null; }
              return (await askFit(ai.generator, request, ai.timeoutMs)).text;
            } });
          if (text !== null) {
            const fit = parseFit(text);
            saved = { score: fit.score, method: 'AI', model: ai.generator.model, reasons: fit.reasons, missing: fit.missing };
            result.aiScored++;
            if (from === 'cache') result.aiReused = (result.aiReused ?? 0) + 1; else aiLeft--;
          }
        } catch (error) {
          // One bad answer is skipped; a provider outage stops AI for this pass (rules estimates continue).
          if (!(error instanceof GenerationUnavailableError) || error.reason !== 'INVALID_OUTPUT') result.aiStoppedBecause = error instanceof GenerationUnavailableError ? error.reason : 'PROVIDER_ERROR';
        }
      }
      if (!saved) {
        const rules = rulesScore(profile, item.job);
        saved = { score: rulesToTen(rules.score), method: 'RULES', model: null,
          reasons: rules.matchedSkills.length ? [`Mentions ${rules.matchedSkills.slice(0, 5).join(', ')} from your skills.`] : ['Little overlap with your titles and skills.'], missing: [] };
        result.rulesScored++;
      }
      await this.database.execute(`INSERT INTO job_scores (user_id, tenant_id, job_id, score, rules_score, method, model, reasons_json, missing_json, profile_hash, job_hash, scored_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (user_id, tenant_id, job_id) DO UPDATE SET score = excluded.score, rules_score = excluded.rules_score, method = excluded.method, model = excluded.model,
          reasons_json = excluded.reasons_json, missing_json = excluded.missing_json, profile_hash = excluded.profile_hash, job_hash = excluded.job_hash, scored_at = excluded.scored_at`,
        [userId, tenantId, item.job.id, saved.score, item.rules, saved.method, saved.model, JSON.stringify(saved.reasons), JSON.stringify(saved.missing), profile.hash, item.hash, this.now().toISOString()]);
      fresh.set(item.job.id, { score: saved.score, method: saved.method });
    }

    return fresh;
  }

  /** The user's scoring profile (titles, skills, summary) from their resume and confirmed facts. */
  async profileFor(userId: string, tenantId: string): Promise<ScoringProfile> {
    const resume = (await this.deps.resumes.get(userId, tenantId))?.resume;
    const facts = await this.deps.persistence.listProfileFacts(userId, tenantId) as Array<{ key: string; value: string }>;
    const searches = (await this.listSearches(userId, tenantId)).filter((search) => search.active);
    return buildScoringProfile(resume, facts, searches.map((search) => search.query));
  }

  /**
   * Fit for job cards, read-only: a stored score when it is still valid (same resume, same posting), otherwise a
   * free rules estimate computed now and not stored. Null when the user has no titles or skills yet.
   */
  async cardScores(userId: string, tenantId: string, jobs: ScorableJob[]): Promise<Map<string, { score: number; method: 'AI' | 'RULES'; reasons: string[] }> | null> {
    const profile = await this.profileFor(userId, tenantId);
    if (!profile.titles.length && !profile.skills.length) return null;
    const out = new Map<string, { score: number; method: 'AI' | 'RULES'; reasons: string[] }>();
    if (!jobs.length) return out;
    const marks = jobs.map((_, index) => `$${index + 3}`).join(', ');
    const stored = new Map((await this.database.query<{ jobId: string; score: number; method: 'AI' | 'RULES'; reasonsJson: string; profileHash: string; jobHash: string }>(
      `SELECT job_id AS "jobId", score, method, reasons_json AS "reasonsJson", profile_hash AS "profileHash", job_hash AS "jobHash"
       FROM job_scores WHERE user_id = $1 AND tenant_id = $2 AND job_id IN (${marks})`, [userId, tenantId, ...jobs.map((job) => job.id)])).map((row) => [row.jobId, row]));
    for (const job of jobs) {
      const previous = stored.get(job.id);
      if (previous && previous.profileHash === profile.hash && previous.jobHash === jobHash(job)) {
        out.set(job.id, { score: previous.score, method: previous.method, reasons: JSON.parse(previous.reasonsJson) as string[] });
        continue;
      }
      const rules = rulesScore(profile, job);
      out.set(job.id, { score: rulesToTen(rules.score), method: 'RULES',
        reasons: rules.matchedSkills.length ? [`Mentions ${rules.matchedSkills.slice(0, 5).join(', ')} from your skills.`] : ['Little overlap with your titles and skills.'] });
    }
    return out;
  }

  /** "Score these with AI": up to 50 listed jobs, within the same caps as a pass. Nothing is queued. */
  async scoreJobs(userId: string, tenantId: string, jobIds: string[]) {
    const ids = [...new Set(jobIds.filter((id) => typeof id === 'string' && id.length <= 200))].slice(0, 50);
    const result = { jobs: ids.length, reused: 0, rulesScored: 0, aiScored: 0, aiStoppedBecause: null as string | null };
    if (!ids.length) return { ...result, scores: {} as Record<string, { score: number; method: 'AI' | 'RULES' }> };
    const profile = await this.profileFor(userId, tenantId);
    if (!profile.titles.length && !profile.skills.length) return { ...result, aiStoppedBecause: 'PROFILE_EMPTY', scores: {} };
    const marks = ids.map((_, index) => `$${index + 1}`).join(', ');
    const jobs = await this.database.query<ScorableJob>(`SELECT id, title, company, location, work_mode AS "workMode", description FROM jobs
      WHERE active = 1 AND id IN (${marks})`, ids);
    const fresh = await this.scoreAndStore(userId, tenantId, profile, jobs, 50, result);
    return { ...result, scores: Object.fromEntries(fresh) };
  }

  private async aiScoresToday(userId: string, tenantId: string): Promise<number> {
    const day = this.now().toISOString().slice(0, 10);
    const row = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM job_scores WHERE user_id = $1 AND tenant_id = $2 AND method = 'AI' AND scored_at >= $3`,
      [userId, tenantId, `${day}T00:00:00`]);
    return Number(row?.count ?? 0);
  }

  // ---- Reading ----------------------------------------------------------------------------------------------

  /** The user's country, where searches without a location look. */
  async home(userId: string, tenantId: string): Promise<Place[]> {
    return this.#homeFrom((await this.deps.resumes.get(userId, tenantId))?.resume.basics?.location);
  }

  /** Where the person lives: from their resume, else the server's default country, else nowhere (no limit). */
  #homeFrom(location: Parameters<typeof homePlaces>[0]): Place[] {
    const home = homePlaces(location);
    return home.length || !this.deps.defaultCountry ? home : [{ country: this.deps.defaultCountry }];
  }

  /** Whether each job is open where its search looks (or, for "Anywhere", in the user's country). Unknown is UNCLEAR; the wrong `searchMode` is NO. */
  async placeMatches(userId: string, tenantId: string, jobs: Array<{ location: string | null; workMode: string | null; searchLocation: string | null; searchMode?: string }>): Promise<PlaceMatch[]> {
    const home = await this.home(userId, tenantId);
    return jobs.map((job) => {
      if (!modeFits(job.searchMode ?? '', job.workMode)) return 'NO';
      const wanted = wantedPlaces(job.searchLocation ?? '', home) ?? home;
      return wanted.length ? matchPlace(job, wanted) : 'UNCLEAR';
    });
  }

  /** Best-scoring active jobs for this user, excluding dismissed ones and duplicates hidden by the listing. */
  async recommendations(userId: string, tenantId: string, options: { minScore?: number; limit?: number; offset?: number } = {}): Promise<{ total: number; rows: Recommendation[] }> {
    const minScore = clampInt(options.minScore ?? 7, 1, 10);
    const limit = clampInt(options.limit ?? 20, 1, 100);
    const offset = clampInt(options.offset ?? 0, 0, 100_000);
    // Only jobs where one of the active searches looks; a job scored before the user moved or narrowed a search drops out.
    const home = await this.home(userId, tenantId);
    const areas = (await this.listSearches(userId, tenantId)).filter((search) => search.active).map((search) => ({ wanted: wantedPlaces(search.location, home), workMode: search.workMode }));
    const wanted = areas.length && areas.every((area) => area.wanted) ? areas.flatMap((area) => area.wanted!) : null;
    const limited = areas.length > 0 && areas.every((area) => area.wanted || area.workMode);
    const keys = limited ? await placeKeys(this.database, areas, true) : [];
    const inPlace = !limited ? '' : keys.length ? `AND ${PLACE_KEY('j')} IN (${keys.map((_, index) => `$${index + 4}`).join(',')})` : 'AND 1 = 0';
    const where = `sc.user_id = $1 AND sc.tenant_id = $2 AND sc.score >= $3 AND j.active = 1 ${inPlace}
      AND NOT EXISTS (SELECT 1 FROM application_queue q WHERE q.user_id = sc.user_id AND q.tenant_id = sc.tenant_id AND q.job_id = sc.job_id AND q.status = 'DISMISSED')
      AND NOT EXISTS (SELECT 1 FROM jobs d WHERE +d.active = 1 AND d.dedupe_key = j.dedupe_key AND d.source_id <> j.source_id
        AND (d.dedupe_rank < j.dedupe_rank OR (d.dedupe_rank = j.dedupe_rank AND d.source_id < j.source_id)))`;
    const total = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM job_scores sc JOIN jobs j ON j.id = sc.job_id WHERE ${where}`, [userId, tenantId, minScore, ...keys]);
    const rows = await this.database.query<Omit<Recommendation, 'reasons' | 'missing' | 'placeUnclear'> & { reasonsJson: string; missingJson: string }>(`SELECT j.id, j.title, j.company, j.location, j.work_mode AS "workMode",
        j.apply_url AS "applyUrl", j.source_url AS "sourceUrl", j.posted_at AS "postedAt", s.attribution, s.name AS "sourceName", ${COMPANY_COLUMNS},
        sc.score, sc.method, sc.model, sc.reasons_json AS "reasonsJson", sc.missing_json AS "missingJson", sc.scored_at AS "scoredAt",
        (SELECT q.status FROM application_queue q WHERE q.user_id = sc.user_id AND q.tenant_id = sc.tenant_id AND q.job_id = sc.job_id) AS "queueStatus"
      FROM job_scores sc JOIN jobs j ON j.id = sc.job_id JOIN job_sources s ON s.id = j.source_id ${COMPANY_JOIN}
      WHERE ${where} ORDER BY sc.score DESC, (sc.method = 'AI') DESC, COALESCE(j.posted_at, j.last_seen_at) DESC LIMIT $${keys.length + 4} OFFSET $${keys.length + 5}`,
      [userId, tenantId, minScore, ...keys, limit, offset]);
    return {
      total: Number(total?.count ?? 0),
      rows: rows.map(({ reasonsJson, missingJson, ...row }) => ({ ...row, placeUnclear: Boolean(wanted) && matchPlace(row, wanted!) === 'UNCLEAR', reasons: JSON.parse(reasonsJson) as string[], missing: JSON.parse(missingJson) as string[] })),
    };
  }

  async queue(userId: string, tenantId: string, statuses: QueueStatus[] = ['QUEUED', 'PREPARING', 'READY']) {
    if (!statuses.length) return [];
    await this.syncPreparing(userId, tenantId);
    const marks = statuses.map((_, index) => `$${index + 3}`).join(', ');
    const rows = await this.database.query<QueueRow>(`SELECT q.id, q.status, q.score, q.session_id AS "sessionId", q.error_code AS "errorCode", q.created_at AS "createdAt", q.updated_at AS "updatedAt",
        q.prepared_by AS "preparedBy", q.fill_state AS "fillState", (SELECT p.status FROM prefill_rehearsals p WHERE p.id = q.prefill_id) AS "fillStatus",
        j.id AS "jobId", j.title, j.company, j.location, j.work_mode AS "workMode", j.apply_url AS "applyUrl", j.source_url AS "sourceUrl", s.attribution,
        ss.name AS "searchName", ss.location AS "searchLocation"
      FROM application_queue q JOIN jobs j ON j.id = q.job_id JOIN job_sources s ON s.id = j.source_id LEFT JOIN saved_searches ss ON ss.id = q.saved_search_id
      WHERE q.user_id = $1 AND q.tenant_id = $2 AND q.status IN (${marks}) ORDER BY q.score DESC, q.created_at ASC LIMIT 200`, [userId, tenantId, ...statuses]);
    const matches = await this.placeMatches(userId, tenantId, rows);
    return rows.map(({ searchLocation: _, ...row }, index) => ({ ...row, placeUnclear: matches[index] !== 'YES' }));
  }

  /**
   * Null unless the user has active searches that have all run at least once and nothing was queued for them in
   * the last `days` days. Then the most useful thing to change, in order: add a CV (nothing to judge fit on),
   * broaden the search (it finds almost nothing), or the best fit is below their minimum score.
   */
  async whyNoMatches(userId: string, tenantId: string, days = 7): Promise<NoMatchReason | null> {
    const searches = (await this.listSearches(userId, tenantId)).filter((search) => search.active);
    if (!searches.length || searches.some((search) => !search.lastRunAt)) return null;
    const since = new Date(this.now().getTime() - days * 86_400_000).toISOString();
    const recent = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM application_queue
      WHERE user_id = $1 AND tenant_id = $2 AND created_at >= $3 AND (saved_search_id IS NOT NULL OR status <> 'DISMISSED')`, [userId, tenantId, since]);
    if (Number(recent?.count ?? 0) > 0) return null;
    const profile = await this.profileFor(userId, tenantId);
    if (!profile.titles.length && !profile.skills.length) return { reason: 'NO_CV' };
    let found = 0;
    const home = await this.home(userId, tenantId);
    for (const search of searches) {
      found += (await this.deps.persistence.listJobs({ query: search.query, location: search.location, home, unclearPlaces: true, workMode: search.workMode,
        minPayYearly: search.minPay, payCurrency: search.payCurrency, includeUnstatedPay: search.includeUnstatedPay, exclude: search.exclude, limit: 1, offset: 0 })).total;
    }
    if (found < 5) return { reason: 'FEW_RESULTS', found };
    const best = await this.database.queryOne<{ best: number | null }>('SELECT MAX(score) AS best FROM job_scores WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
    return { reason: 'BELOW_MINIMUM', best: Number(best?.best ?? 1), minimum: Math.min(...searches.map((search) => search.minScore)) };
  }

  async counts(userId: string, tenantId: string): Promise<Record<QueueStatus, number>> {
    await this.syncPreparing(userId, tenantId);
    const rows = await this.database.query<{ status: QueueStatus; count: number }>(`SELECT status, COUNT(*) AS count FROM application_queue WHERE user_id = $1 AND tenant_id = $2 GROUP BY status`, [userId, tenantId]);
    const counts = { QUEUED: 0, PREPARING: 0, READY: 0, APPROVED: 0, DISMISSED: 0, FAILED: 0 } as Record<QueueStatus, number>;
    for (const row of rows) counts[row.status] = Number(row.count);
    return counts;
  }

  /** Dismiss a queued job, or a recommended job that was never queued (so it stops being recommended). */
  async dismiss(userId: string, tenantId: string, jobId: string): Promise<void> {
    const score = await this.database.queryOne<{ score: number }>('SELECT score FROM job_scores WHERE user_id = $1 AND tenant_id = $2 AND job_id = $3', [userId, tenantId, jobId]);
    const queued = await this.database.queryOne<{ id: string }>('SELECT id FROM application_queue WHERE user_id = $1 AND tenant_id = $2 AND job_id = $3', [userId, tenantId, jobId]);
    if (!score && !queued) throw new ScoringError('NOT_FOUND', 'That job is not in your recommendations.');
    const now = this.now().toISOString();
    await this.database.execute(`INSERT INTO application_queue (id, user_id, tenant_id, job_id, status, score, created_at, updated_at) VALUES ($1, $2, $3, $4, 'DISMISSED', $5, $6, $6)
      ON CONFLICT (user_id, tenant_id, job_id) DO UPDATE SET status = 'DISMISSED', updated_at = excluded.updated_at`,
      [randomUUID(), userId, tenantId, jobId, score?.score ?? 1, now]);
  }

  /**
   * PREPARING follows its Instant Apply session: extracted → READY (materials can be drafted and reviewed),
   * failed → FAILED, cancelled → back to QUEUED.
   */
  private async syncPreparing(userId: string, tenantId: string): Promise<void> {
    await this.database.execute(`UPDATE application_queue SET
        status = CASE (SELECT s.status FROM instant_apply_sessions s WHERE s.id = application_queue.session_id)
          WHEN 'EXTRACTED' THEN 'READY' WHEN 'FAILED' THEN 'FAILED' WHEN 'CANCELLED' THEN 'QUEUED' ELSE status END,
        error_code = CASE (SELECT s.status FROM instant_apply_sessions s WHERE s.id = application_queue.session_id) WHEN 'FAILED' THEN 'EXTRACTION_FAILED' ELSE error_code END,
        updated_at = $1
      WHERE user_id = $2 AND tenant_id = $3 AND status = 'PREPARING'
        AND (SELECT s.status FROM instant_apply_sessions s WHERE s.id = application_queue.session_id) IN ('EXTRACTED', 'FAILED', 'CANCELLED')`,
      [this.now().toISOString(), userId, tenantId]);
  }

  /** The user reviewed a READY application and will submit it. Returns false when it is not READY. */
  async approve(userId: string, tenantId: string, jobId: string): Promise<boolean> {
    await this.syncPreparing(userId, tenantId);
    const result = await this.database.execute(`UPDATE application_queue SET status = 'APPROVED', updated_at = $1
      WHERE user_id = $2 AND tenant_id = $3 AND job_id = $4 AND status = 'READY'`, [this.now().toISOString(), userId, tenantId, jobId]);
    return result.changes > 0;
  }

  async queuedJob(userId: string, tenantId: string, jobId: string) {
    return this.database.queryOne<{ status: QueueStatus; applyUrl: string | null; sourceUrl: string | null }>(`SELECT q.status, j.apply_url AS "applyUrl", j.source_url AS "sourceUrl"
      FROM application_queue q JOIN jobs j ON j.id = q.job_id WHERE q.user_id = $1 AND q.tenant_id = $2 AND q.job_id = $3`, [userId, tenantId, jobId]);
  }

  /** Links a queued job to the Instant Apply session prepared for it (manual "Prepare" or the pipeline). */
  async markPreparing(userId: string, tenantId: string, jobId: string, sessionId: string, by: 'USER' | 'PIPELINE' = 'USER'): Promise<void> {
    const now = this.now().toISOString();
    await this.database.execute(`UPDATE application_queue SET status = 'PREPARING', session_id = $1, error_code = NULL, prepared_at = $2, prepared_by = $6,
        fill_state = NULL, prefill_id = NULL, updated_at = $2
      WHERE user_id = $3 AND tenant_id = $4 AND job_id = $5 AND status IN ('QUEUED', 'FAILED')`, [sessionId, now, userId, tenantId, jobId, by]);
  }
}

/** LOCAL is kept in its own column, local_only (migration 045). */
const storedMode = (workMode: WorkMode) => workMode === 'LOCAL' ? '' : workMode;

function validateSearch(input: SavedSearchInput, creating: boolean): Partial<Omit<SavedSearch, 'id'>> {
  const out: Partial<Omit<SavedSearch, 'id'>> = {};
  const text = (value: unknown, field: string, max: number, required = false) => {
    if (value === undefined) { if (required) throw new ScoringError('VALIDATION', `${field} is required.`); return undefined; }
    if (typeof value !== 'string') throw new ScoringError('VALIDATION', `${field} must be text.`);
    const trimmed = value.trim();
    if (required && !trimmed) throw new ScoringError('VALIDATION', `${field} is required.`);
    if (trimmed.length > max) throw new ScoringError('VALIDATION', `${field} must be at most ${max} characters.`);
    return trimmed;
  };
  out.name = text(input.name, 'name', 100, creating);
  out.query = text(input.query, 'query', 100);
  out.location = text(input.location, 'location', 100);
  if (input.workMode !== undefined) {
    if (!['', 'REMOTE', 'HYBRID', 'ONSITE', 'LOCAL'].includes(String(input.workMode))) throw new ScoringError('VALIDATION', 'workMode must be REMOTE, HYBRID, ONSITE, LOCAL or empty.');
    out.workMode = input.workMode as WorkMode;
  }
  if (input.minScore !== undefined) {
    const value = Number(input.minScore);
    if (!Number.isInteger(value) || value < 1 || value > 10) throw new ScoringError('VALIDATION', 'minScore must be a whole number from 1 to 10.');
    out.minScore = value;
  }
  if (input.active !== undefined) {
    if (typeof input.active !== 'boolean') throw new ScoringError('VALIDATION', 'active must be true or false.');
    out.active = input.active;
  }
  if (input.minPay !== undefined) {
    if (input.minPay === null || input.minPay === '') out.minPay = null;
    else {
      const value = Number(input.minPay);
      if (!Number.isFinite(value) || value <= 0 || value > 100_000_000) throw new ScoringError('VALIDATION', 'minPay must be a positive yearly amount.');
      out.minPay = Math.round(value);
    }
  }
  if (input.payCurrency !== undefined) {
    if (input.payCurrency === null || input.payCurrency === '') out.payCurrency = null;
    else if (typeof input.payCurrency !== 'string' || !/^[A-Za-z]{3}$/.test(input.payCurrency)) throw new ScoringError('VALIDATION', 'payCurrency must be a 3-letter code such as USD.');
    else out.payCurrency = input.payCurrency.toUpperCase();
  }
  if (input.includeUnstatedPay !== undefined) {
    if (typeof input.includeUnstatedPay !== 'boolean') throw new ScoringError('VALIDATION', 'includeUnstatedPay must be true or false.');
    out.includeUnstatedPay = input.includeUnstatedPay;
  }
  if (input.exclude !== undefined) {
    if (!Array.isArray(input.exclude) || input.exclude.length > 20 || input.exclude.some((word) => typeof word !== 'string' || word.trim().length < 2 || word.length > 60)) {
      throw new ScoringError('VALIDATION', 'exclude must be up to 20 words or phrases (2-60 characters each).');
    }
    out.exclude = [...new Set((input.exclude as string[]).map((word) => word.trim()))];
  }
  if (creating && out.minPay && !out.payCurrency) throw new ScoringError('VALIDATION', 'A minimum pay needs a currency.');
  if (creating && !out.query && !out.location && !out.workMode) throw new ScoringError('VALIDATION', 'Give the search at least a role, skill, location or work mode.');
  return out;
}

function clampInt(value: number, min: number, max: number): number {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : min;
}
