/**
 * Builds the scoring service the same way for the API, the worker and the admin CLI.
 * AI scoring uses the configured model (JOBPILOT_LLM_*, docs/llm-strategy.md); without one, scores are rules-only estimates.
 */
import { countryName } from '../../matching/src/places.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import type { ResumeService } from '../../resume/src/resume-service.ts';
import type { GeneratorConfig } from '../../generation/src/text-generation.ts';
import { answerCacheFor, aiFromEnv } from './ai-runtime.ts';
import { ScoringService } from '../../scoring/src/scoring-service.ts';
import { PipelineService, readCap } from '../../scoring/src/pipeline-service.ts';
import type { InstantApplyService } from '../../instant-apply/src/instant-apply-service.ts';
import { PrefillError, type PrefillRehearsalService } from '../../browser-prefill/src/prefill-service.ts';
import type { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import { BillingError, type BillingService } from '../../billing/src/billing-service.ts';

export function readAiScoresPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JOBPILOT_AI_SCORES_PER_USER_PER_DAY;
  if (raw === undefined || raw === '') return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 1000) throw new Error('JOBPILOT_AI_SCORES_PER_USER_PER_DAY must be a whole number from 0 to 1000.');
  return value;
}

export function createScoringService(store: DatabasePort, resumes: Pick<ResumeService, 'get'>, generation: GeneratorConfig | null = aiFromEnv(store),
  env: NodeJS.ProcessEnv = process.env): ScoringService {
  const perDay = readAiScoresPerDay(env);
  return new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: perDay > 0 ? generation : null, aiPerUserPerDay: perDay,
    defaultCountry: readDefaultCountry(env), answerCache: answerCacheFor(store, env) });
}

/**
 * JOBPILOT_DEFAULT_COUNTRY: the country assumed when a resume gives none. Unset: NG (JobPilot launches in Nigeria).
 * `none`: no limit. Anything else must be a two-letter country code JobPilot knows, or start-up stops.
 */
export function readDefaultCountry(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.JOBPILOT_DEFAULT_COUNTRY?.trim();
  if (value === undefined || value === '') return 'NG';
  if (value.toLowerCase() === 'none') return null;
  const code = value.toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || !countryName(code)) throw new Error(`JOBPILOT_DEFAULT_COUNTRY must be a two-letter country code (such as NG) or none, not "${value}".`);
  return code;
}

export function readPipelineCaps(env: NodeJS.ProcessEnv = process.env) {
  return {
    preparePerDay: readCap(env, 'JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY', 20, 500),
    fillPerDay: readCap(env, 'JOBPILOT_AUTO_FILL_PER_USER_PER_DAY', 10, 200),
    submitPerDay: readCap(env, 'JOBPILOT_AUTO_SUBMIT_PER_USER_PER_DAY', 10, 100),
  };
}

/**
 * The pipeline uses the same services as the buttons a user would press: Instant Apply extraction for "Prepare",
 * and a prefill rehearsal for "Fill" (a submit run on searches with auto-submit), after the same plan check the API does.
 */
export function createPipelineService(store: DatabasePort, deps: {
  scoring: ScoringService; instantApply: Pick<InstantApplyService, 'createIntake' | 'getSession'>; prefill: Pick<PrefillRehearsalService, 'request'>;
  candidateProfiles: Pick<CandidateProfileService, 'getSessionProfile' | 'selectForSession'>; billing: Pick<BillingService, 'assertWithinLimit'>;
}, env: NodeJS.ProcessEnv = process.env): PipelineService {
  return new PipelineService(store, {
    scoring: deps.scoring,
    caps: readPipelineCaps(env),
    prepare: async (userId, tenantId, sourceUrl, key) => ({ sessionId: (await deps.instantApply.createIntake(userId, tenantId, sourceUrl, key, '1')).session.id }),
    fill: async ({ userId, tenantId, sessionId, profileId, idempotencyKey, submit }) => {
      // Respect a profile the user already picked for this job; otherwise use the search's profile.
      if (!await deps.candidateProfiles.getSessionProfile(userId, tenantId, sessionId)) {
        try { await deps.candidateProfiles.selectForSession(userId, tenantId, sessionId, profileId); }
        catch { return { reason: 'NO_PROFILE' }; }
      }
      try { await deps.billing.assertWithinLimit(userId, tenantId, 'rehearsal'); }
      catch (error) { if (error instanceof BillingError && error.code === 'PLAN_LIMIT') return { reason: 'PLAN_LIMIT' }; throw error; }
      const session = await deps.instantApply.getSession(sessionId, userId, tenantId);
      if (!session) return { reason: 'ERROR' };
      // consent and submitConsent are the user's recorded consents on the saved search (PIPELINE_CONSENT.fill and .submit).
      const request = (mode: 'REHEARSAL' | 'SUBMIT') => deps.prefill.request({ userId, tenantId, sessionId, sourceUrl: session.sourceUrl, formUrl: null, idempotencyKey,
        consent: true, mode, submitConsent: mode === 'SUBMIT' });
      if (submit) {
        try { return { prefillId: (await request('SUBMIT')).record.id, submitted: true }; }
        catch (error) {
          // A gate said no (server or site not allowed, user not Autonomous, already submitted): fill it for the user to submit.
          if (!(error instanceof PrefillError && (error.code === 'PREFILL_DISABLED' || error.code === 'CONFLICT'))) throw error;
        }
      }
      try {
        return { prefillId: (await request('REHEARSAL')).record.id, submitted: false };
      } catch (error) {
        if (error instanceof PrefillError && (error.code === 'VALIDATION' || error.code === 'PREFILL_DISABLED')) return { reason: 'UNSUPPORTED' };
        throw error;
      }
    },
  });
}
