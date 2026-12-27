/**
 * The AI step of a tailored CV (docs/features/tailored-applications.md): the points chosen by the rules, worded by the
 * Tailor model. Only when the user has AI generation on. The first result for a CV and job is stored and always reused,
 * so the CV and letter that were reviewed are the ones sent.
 */
import { createHash } from 'node:crypto';
import type { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import { aiFor, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { REWORD_PROMPT_VERSION, rewordPoints } from '../../generation/src/reword-points.ts';
import type { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import type { TailorJob } from '../../tailoring/src/tailor.ts';

export type RewordCv = (task: { userId: string; tenantId: string; points: string[]; job: TailorJob }) => Promise<string[]>;

/** Without `config` it only reuses stored wording: a page or download never waits for a model. */
export function cvRewording(deps: { persistence: Pick<ApiPersistence, 'findCvRewording' | 'saveCvRewording'>;
  candidateProfiles: Pick<CandidateProfileService, 'getGenerationPreference'>; config?: GeneratorConfig | null }): RewordCv {
  return async ({ userId, tenantId, points, job }) => {
    if (!points.length || !(await deps.candidateProfiles.getGenerationPreference(userId, tenantId)).enabled) return points;
    const hash = createHash('sha256').update(JSON.stringify([REWORD_PROMPT_VERSION, points, job.title, job.description])).digest('hex');
    const stored = await deps.persistence.findCvRewording(userId, tenantId, hash);
    if (stored) return stored;
    const config = await aiFor(deps.config ?? null, userId);
    if (!config) return points;
    // A failure is stored too, as the user's own words: a later run must not word a CV the user already reviewed differently.
    const result = await rewordPoints(config, points, job, userId).catch(() => ({ points, model: null }));
    return deps.persistence.saveCvRewording(userId, tenantId, hash, result.points, result.model);
  };
}
