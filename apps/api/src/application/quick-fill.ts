/**
 * One-click apply for the Chrome extension (docs/features/extension-one-click.md).
 *
 * The extension sends the job, then calls this once to learn what to fill and, if the user allowed it, once more with
 * the open questions still empty on the form. Everything stays inside the existing rules:
 * - values are the same ones GET /fill-data returns: confirmed facts, approved drafts, saved answers per autopilot flags;
 * - a profile is picked automatically only when the user has exactly one, otherwise the user chooses;
 * - drafting needs JOBPILOT_PREFILL_AI_DRAFTS=true, the user's global generation opt-in (Settings) and the extension's
 *   "Let AI draft open questions" switch, sent as draftOpenQuestions:true. A per-job SCREENING_ANSWERS consent is then
 *   granted for that job only (24 h, at most 2 drafts), like the consent button on the session page;
 * - sensitive questions are never sent to the model; drafts are saved as a material that needs review and are never
 *   submitted by JobPilot: the user reads them in their own tab and submits there.
 */
import { autopilotFlagsFromEnv } from '../../../../packages/browser-prefill/src/autopilot.ts';
import { BillingError } from '../../../../packages/billing/src/billing-service.ts';
import { CandidateProfileError } from '../../../../packages/candidate-profiles/src/candidate-profile-service.ts';
import { SENSITIVE_QUESTION } from '../../../../packages/matching/src/matching.ts';
import { applicationAnswers, billing, candidateProfiles, fillFacts, instantApply, persistence } from '../composition.ts';
import { rateLimitAllowed } from '../http/http.ts';
import { assessSessionRequirements, draftScreeningWithModelOrTemplate, parseScreeningContent, saveMaterial } from './drafting.ts';
import { sessionTailoredMaterials } from './tailored.ts';

export interface FillField { key: string; value: string }

/** What the extension may fill for this session and profile: confirmed and approved values only. */
export async function buildFillFields(userId: string, tenantId: string, sessionId: string, profile: { profileId: string; version: number }): Promise<FillField[]> {
  // Only what the user confirmed: verified facts, and approved drafts made from the profile version this session uses.
  const facts = (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId)).filter((fact) => fact.verified);
  const materials = (await persistence.listApprovedSessionMaterials(sessionId, userId, tenantId))
    .filter((material) => material.profileId === profile.profileId && material.profileVersion === profile.version);
  const materialKeys: Record<string, string[]> = { COVER_LETTER: ['cover letter'], TAILORED_CV: ['resume', 'cv'] };
  // Saved answers follow the same autopilot switches as the server rehearsal (off by default). The extension fills
  // them in the user's own signed-in tab, so no external login ever reaches JobPilot.
  const flags = autopilotFlagsFromEnv();
  const categoryKeys: Record<string, string> = { WORK_AUTHORIZATION: 'authorized to work', VISA_SPONSORSHIP: 'sponsorship', SALARY: 'salary',
    NOTICE_PERIOD: 'notice period', RELOCATION: 'relocation', EEO_GENDER: 'gender', EEO_RACE_ETHNICITY: 'ethnicity', EEO_VETERAN: 'veteran', EEO_DISABILITY: 'disability' };
  const savedAnswers = (flags.reuseAnswers || flags.sensitiveDefaults ? await applicationAnswers.forPlanning(userId, tenantId) : [])
    .flatMap((item) => item.question && flags.reuseAnswers && (flags.sensitiveDefaults || !SENSITIVE_QUESTION.test(item.question)) ? [{ key: item.question, value: item.answer }]
      : item.category && flags.sensitiveDefaults ? [{ key: categoryKeys[item.category], value: item.answer }] : []);
  const seen = new Set<string>();
  // Approved screening answers fill the matching question on the employer form.
  const approvedAnswers = materials.filter((material) => material.type === 'SCREENING_ANSWERS').flatMap((material) => parseScreeningContent(material.content));
  const withResume = await fillFacts(userId, tenantId, facts.map((fact) => ({ key: fact.key, value: fact.value, verified: true })));
  // The cover letter tailored to this job from the user's own resume, unless they approved one of their own (that wins:
  // it comes first). Same letter the server fill uses (docs/features/tailored-applications.md).
  const tailored = materials.some((material) => material.type === 'COVER_LETTER') ? null : await sessionTailoredMaterials(userId, tenantId, sessionId);
  return [...withResume.map((fact) => ({ key: fact.key, value: fact.value })), ...approvedAnswers,
    ...materials.flatMap((material) => (materialKeys[material.type] ?? []).map((key) => ({ key, value: material.content }))),
    ...(tailored ? [{ key: 'cover letter', value: tailored.coverLetter }] : []), ...savedAnswers]
    .filter((field) => !seen.has(field.key) && seen.add(field.key)); // newest approved draft per key wins
}

/** Why no drafts came back, so the extension can say what to change. */
export type DraftSkip = 'NOT_REQUESTED' | 'DISABLED' | 'GENERATION_DISABLED' | 'BUDGET_EXHAUSTED' | 'PLAN_LIMIT' | 'RATE_LIMITED' | 'NOTHING_TO_DRAFT';
export interface QuickFillDraft { question: string; answer: string; sources: number }
export interface QuickFillResult {
  instantApplySessionId: string; fields: FillField[]; profileAutoSelected: boolean;
  drafts: QuickFillDraft[]; draftMaterialId: string | null; draftsSkipped: DraftSkip | null; automatedSubmission: false;
  /** The user's sensitive-answers setting (JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS with encryption): the extension fills
   *  gender, ethnicity, veteran and disability questions, and equal-opportunity pages, only when this is true. */
  sensitiveAnswers: boolean;
}
type QuickFillError = { status: number; error: { code: string; message: string } };

export const MAX_QUICK_QUESTIONS = 10;

/** Questions from the page: strings only, trimmed, bounded, without duplicates or anything sensitive. */
export function readQuickQuestions(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_QUICK_QUESTIONS || value.some((item) => typeof item !== 'string' || item.length > 500)) return null;
  return [...new Set((value as string[]).map((item) => item.replace(/\s+/g, ' ').trim()).filter((item) => item.length >= 3 && !SENSITIVE_QUESTION.test(item)))];
}

export async function quickFill(userId: string, tenantId: string, sessionId: string, body: Record<string, unknown>): Promise<QuickFillResult | QuickFillError> {
  const questions = readQuickQuestions(body.questions);
  if (!questions) return { status: 400, error: { code: 'VALIDATION', message: `Send up to ${MAX_QUICK_QUESTIONS} questions, each up to 500 characters.` } };
  const session = await instantApply.getSession(sessionId, userId, tenantId);
  if (!session) return { status: 404, error: { code: 'NOT_FOUND', message: 'Intake session not found.' } };
  if (session.status !== 'EXTRACTED' || !session.job) return { status: 409, error: { code: 'NOT_READY', message: 'JobPilot is still reading this job. Try again in a moment.' } };

  let profile = await candidateProfiles.getSessionProfile(userId, tenantId, session.id);
  let profileAutoSelected = false;
  if (!profile) {
    const profiles = await candidateProfiles.list(userId, tenantId) as Array<{ id: string }>;
    if (profiles.length !== 1) {
      return { status: 409, error: { code: 'PROFILE_REQUIRED', message: profiles.length
        ? 'You have more than one candidate profile. Pick the one for this job in JobPilot, then click Apply again.'
        : 'Create a candidate profile in JobPilot first, then click Apply again.' } };
    }
    await candidateProfiles.selectForSession(userId, tenantId, session.id, profiles[0].id);
    profile = await candidateProfiles.getSessionProfile(userId, tenantId, session.id);
    if (!profile) throw new Error('Profile selection completed without a readable snapshot.');
    profileAutoSelected = true;
  }
  const fields = await buildFillFields(userId, tenantId, session.id, profile);
  const base = { instantApplySessionId: session.id, fields, profileAutoSelected, automatedSubmission: false as const, sensitiveAnswers: autopilotFlagsFromEnv().sensitiveDefaults };
  const skip = (draftsSkipped: DraftSkip): QuickFillResult => ({ ...base, drafts: [], draftMaterialId: null, draftsSkipped });

  if (body.draftOpenQuestions !== true) return skip('NOT_REQUESTED');
  if (!questions.length) return skip('NOTHING_TO_DRAFT');
  if (process.env.JOBPILOT_PREFILL_AI_DRAFTS !== 'true') return skip('DISABLED');
  if (!await rateLimitAllowed(`instant-apply-draft:${tenantId}:${userId}`, 10, 60_000)) return skip('RATE_LIMITED');
  const preference = await candidateProfiles.getGenerationPreference(userId, tenantId);
  if (!preference.enabled) return skip('GENERATION_DISABLED');
  try { await billing.assertWithinLimit(userId, tenantId, 'draft'); }
  catch (error) { if (error instanceof BillingError && error.code === 'PLAN_LIMIT') return skip('PLAN_LIMIT'); throw error; }

  let consent: { id: string };
  try { consent = await candidateProfiles.assertCanGenerate(userId, tenantId, session.id, 'SCREENING_ANSWERS'); }
  catch (error) {
    if (!(error instanceof CandidateProfileError)) throw error;
    if (error.code === 'BUDGET_EXHAUSTED') return skip('BUDGET_EXHAUSTED');
    if (error.code !== 'CONSENT_REQUIRED') throw error;
    // The user asked for drafts with the extension switch: grant this job only, for screening answers only.
    await candidateProfiles.grantGenerationConsent(userId, tenantId, session.id, { materialTypes: ['SCREENING_ANSWERS'], maxMaterials: Math.min(2, preference.maxMaterialsPerJob) });
    consent = await candidateProfiles.assertCanGenerate(userId, tenantId, session.id, 'SCREENING_ANSWERS');
  }

  const job = { title: session.job.title ?? 'this role', company: session.job.company ?? 'the employer', description: session.job.description };
  const facts = await candidateProfiles.getSessionFacts(userId, tenantId, session.id);
  const assessments = await assessSessionRequirements(session, facts, userId, tenantId);
  const screening = await draftScreeningWithModelOrTemplate(userId, tenantId, job, questions, assessments, facts);
  const drafts = screening.answers.flatMap((answer, index) => answer.status === 'DRAFTED' && answer.answer?.trim() && answer.factIds.length
    ? [{ question: questions[index], answer: answer.answer.trim(), sources: answer.factIds.length }] : []);
  if (!drafts.length) return skip('NOTHING_TO_DRAFT');
  const material = await saveMaterial(userId, tenantId, { instantApplySessionId: session.id }, 'SCREENING_ANSWERS', screening.content,
    { ...screening, warnings: [...screening.warnings, 'Drafted by one-click apply in the extension; read it on the form before you submit.'] },
    { profileId: profile.profileId, profileVersion: profile.version, generationConsentId: consent.id,
      sourceFactIds: [...new Set(screening.answers.flatMap((answer) => answer.factIds).filter((id) => !id.startsWith('resume:')))], sourceCvDocumentId: null });
  return { ...base, drafts, draftMaterialId: material.id, draftsSkipped: null };
}
