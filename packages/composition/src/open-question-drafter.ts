/**
 * Per-job drafter for open-ended form questions during a prefill run (docs/features/ai-form-fill.md).
 *
 * Unlike AI field mapping (fact names only), drafting sends confirmed fact VALUES and the job posting to the model,
 * so it reuses the exact gate of the screening-answers draft button: the user's generation preference and this job's
 * per-job generation consent for SCREENING_ANSWERS, pinned to the selected profile version. Every batch is saved as a
 * SCREENING_ANSWERS material (NEEDS_USER_REVIEW) with provenance, which also counts against the job's generation limit.
 * If the save is refused (limit reached, consent revoked mid-run), nothing is filled.
 */
import { generateScreeningAnswers, type GeneratorConfig, type GenerationFact } from '../../generation/src/text-generation.ts';
import { SENSITIVE_QUESTION } from '../../matching/src/matching.ts';
import { resumeEvidence, type Resume } from '../../resume/src/resume.ts';
import type { AnswerDrafter } from '../../browser-prefill/src/prefill-rehearsal.ts';
import type { SaveMaterialInput } from '../../persistence/src/api-persistence.ts';

export interface OpenQuestionDrafterDeps {
  config: GeneratorConfig;
  candidateProfiles: {
    assertCanGenerate(userId: string, tenantId: string, sessionId: string, type: 'SCREENING_ANSWERS'): Promise<{ id: string }>;
    getSessionFacts(userId: string, tenantId: string, sessionId: string): Promise<Array<{ id: string; key: string; value: string; verified: boolean | number }>>;
  };
  sessions: { getSession(id: string, userId: string, tenantId: string): Promise<{ job?: { title?: string | null; company?: string | null; description?: string | null } | null } | null> };
  resumes: { get(userId: string, tenantId: string): Promise<{ resume: Resume } | null> };
  persistence: { saveMaterial(input: SaveMaterialInput): Promise<string> };
  /** Test seam; defaults to the shared grounded screening generator. */
  generate?: typeof generateScreeningAnswers;
}
export interface DrafterTask { sessionId: string; userId: string; tenantId: string; profile: { profileId: string; version: number } }

/** A drafter for this job, or undefined when drafting is not allowed or there is nothing to ground answers in. */
export async function createOpenQuestionDrafter(deps: OpenQuestionDrafterDeps, task: DrafterTask): Promise<AnswerDrafter | undefined> {
  const { sessionId, userId, tenantId, profile } = task;
  let consent: { id: string };
  try { consent = await deps.candidateProfiles.assertCanGenerate(userId, tenantId, sessionId, 'SCREENING_ANSWERS'); } catch { return undefined; }
  const session = await deps.sessions.getSession(sessionId, userId, tenantId);
  if (!session?.job) return undefined;
  const job = { title: session.job.title ?? 'this role', company: session.job.company ?? 'the employer', description: session.job.description ?? null };
  const sessionFacts = (await deps.candidateProfiles.getSessionFacts(userId, tenantId, sessionId)).filter((fact) => Boolean(fact.verified) && fact.value.trim());
  const resume = (await deps.resumes.get(userId, tenantId))?.resume;
  const evidence: GenerationFact[] = [
    ...sessionFacts.map((fact) => ({ id: fact.id, key: fact.key, value: fact.value, verified: true })),
    ...(resume ? resumeEvidence(resume).map((item) => ({ ...item, verified: true })) : []),
  ];
  if (!evidence.length) return undefined;
  const keyOf = new Map(evidence.map((fact) => [fact.id, fact.key]));
  const generate = deps.generate ?? generateScreeningAnswers;

  return async (questions) => {
    const screening = await generate(deps.config, job, questions, evidence, (question) => SENSITIVE_QUESTION.test(question), userId);
    const drafted = screening.answers.flatMap((answer, index) => answer.status === 'DRAFTED' && answer.answer && answer.factIds.length
      ? [{ index, text: answer.answer, factKeys: answer.factIds.map((id) => keyOf.get(id) ?? id) }] : []);
    if (!drafted.length) return [];
    // Saved before anything is filled: a refused save (limit, revoked consent) throws and the form keeps no draft.
    await deps.persistence.saveMaterial({ userId, tenantId, instantApplySessionId: sessionId, type: 'SCREENING_ANSWERS',
      content: screening.content, claims: screening.claims, warnings: [...screening.warnings, 'Drafted while filling the application form.'],
      provenance: { profileId: profile.profileId, profileVersion: profile.version, generationConsentId: consent.id,
        sourceFactIds: [...new Set(drafted.flatMap((item) => screening.answers[item.index].factIds).filter((id) => !id.startsWith('resume:')))],
        sourceCvDocumentId: null } });
    return drafted;
  };
}
