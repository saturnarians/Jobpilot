/**
 * Composition of the prefill rehearsal service, shared by the API (which only queues rehearsals outside
 * tests) and `pnpm worker` (which runs them). Keeping one composition stops the two processes from drifting.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import { ExecutionSettingsService } from '../../execution/src/execution-settings.ts';
import { CvStorageService } from '../../storage/src/cv-storage.ts';
import { ApplicationAnswersService } from '../../application-answers/src/answers-service.ts';
import { PrefillRehearsalService } from '../../browser-prefill/src/prefill-service.ts';
import { enabledPrefillAdapters, type BrowserSession } from '../../browser-prefill/src/prefill-rehearsal.ts';
import { autopilotFlagsFromEnv } from '../../browser-prefill/src/autopilot.ts';
import { openStagehandSession, stagehandOptionsFromEnv } from '../../browser-prefill/src/stagehand-session.ts';
import { ResumeService } from '../../resume/src/resume-service.ts';
import { resumeFillFields } from '../../resume/src/resume.ts';
import { SecretBox } from '../../security/src/secret-box.ts';
import { createAiFieldMapper } from '../../browser-prefill/src/ai-field-map.ts';
import { aiFromEnv, answerCacheFor, ownKeyConfig } from './ai-runtime.ts';
import { OwnAiKeyService, ownAiOptionsFromEnv } from '../../own-ai/src/own-ai-service.ts';
import { stepChooserFor } from '../../step-chooser/src/step-chooser.ts';
import { InstantApplyService } from '../../instant-apply/src/instant-apply-service.ts';
import { createOpenQuestionDrafter } from './open-question-drafter.ts';
import { validateJobUrl } from '../../extraction/src/public-job-fetch.ts';
import { parseScreeningContent } from '../../application-answers/src/answers.ts';
import { CvImportService } from '../../cv-import/src/cv-import-service.ts';
import { cvRewording } from './cv-rewording.ts';
import { tailoredCvFile, tailoredMaterials, tailoringEnabled } from './tailored-materials.ts';

export type FillFact = { key: string; value: string; verified: boolean };

/** Confirmed facts first; resume fields fill keys the facts don't cover (the resume is the user's own statement). */
export async function mergeResumeFacts(resumes: ResumeService, userId: string, tenantId: string, facts: FillFact[]): Promise<FillFact[]> {
  const resume = (await resumes.get(userId, tenantId))?.resume;
  const known = new Set(facts.map((fact) => fact.key.trim().toLowerCase()));
  return [...facts, ...(resume ? resumeFillFields(resume).filter((field) => !known.has(field.key)).map((field) => ({ ...field, verified: true })) : [])];
}

/**
 * For integration tests only: a browser session (real Chrome pointed at a local copy of a form) and the
 * public-address check that goes with it (tests/full-journey.browser.integration.test.ts). Production passes nothing.
 */
export interface PrefillRuntimeOverrides {
  openSession?: () => Promise<BrowserSession>;
  isPublicUrl?: (url: string) => Promise<boolean>;
}

export function createPrefillRuntime(store: DatabasePort, env: Record<string, string | undefined> = process.env, overrides: PrefillRuntimeOverrides = {}) {
  const persistence = new ApiPersistence(store);
  const candidateProfiles = new CandidateProfileService(store);
  const executionSettings = new ExecutionSettingsService(store);
  const cvStorage = new CvStorageService(store);
  const applicationAnswers = new ApplicationAnswersService(store, SecretBox.fromEnv(env));
  const ownAiKeys = new OwnAiKeyService(store, ownAiOptionsFromEnv(env));
  const resumes = new ResumeService(store);
  const useFixture = env.NODE_ENV === 'test' && env.JOBPILOT_TEST_PREFILL_FIXTURE === '1';
  // Drafting open questions during a fill sends confirmed fact values to the model, so it needs its own switch
  // (JOBPILOT_PREFILL_AI_DRAFTS=true), a configured model, and the job's generation consent for screening answers.
  const draftModel = env.JOBPILOT_PREFILL_AI_DRAFTS === 'true' ? aiFromEnv(store, env) : null;
  const sessions = new InstantApplyService(store);
  const cvReader = new CvImportService(cvStorage, resumes);
  const tailor = tailoringEnabled(env);
  const reword = cvRewording({ persistence, candidateProfiles, config: tailor ? aiFromEnv(store, env) : null });
  const service = new PrefillRehearsalService(store, {
    enabledAdapters: () => enabledPrefillAdapters(env),
    // Autopilot (saved answers, sensitive defaults, submit): every flag is off unless set; see docs/features/autopilot.md.
    autopilot: () => autopilotFlagsFromEnv(env),
    // Each user opts in to automatic submission by choosing the Autonomous execution mode.
    userAllowsSubmit: async (userId, tenantId) => (await executionSettings.getPreference(userId, tenantId)).mode === 'AUTONOMOUS',
    // Approved submit (ADR-0003): the user reviewed the fill and approved it. Manual mode never submits.
    userAllowsApprovedSubmit: async (userId, tenantId) => (await executionSettings.getPreference(userId, tenantId)).mode !== 'MANUAL',
    // Dev only: in a visible browser, wait for the developer to solve a verification check themselves.
    humanChallengeWaitMs: env.NODE_ENV !== 'production' && env.JOBPILOT_PREFILL_HEADFUL === 'true'
      ? Math.max(0, Math.min(600_000, Number(env.JOBPILOT_PREFILL_HUMAN_WAIT_MS ?? 180_000) || 0)) : 0,
    openSession: overrides.openSession ?? (useFixture ? async () => fixturePrefillSession() : () => openStagehandSession(stagehandOptionsFromEnv(env))),
    // Any-site filling: the same public-address check as job-page extraction (HTTPS, public IPv4 only).
    isPublicUrl: overrides.isPublicUrl ?? (async (url) => { try { await validateJobUrl(url); return true; } catch { return false; } }),
    // AI field mapping (labels and fact names only); needs a configured model and JOBPILOT_PREFILL_AI_MAPPING=true.
    mapFields: env.JOBPILOT_PREFILL_AI_MAPPING === 'true' ? createAiFieldMapper(aiFromEnv(store, env), answerCacheFor(store, env)) : null,
    // Same inputs as the extension's fill-data: confirmed facts, resume fields and drafts approved for the pinned profile version.
    loadInputs: async ({ sessionId, userId, tenantId }) => {
      const profile = await candidateProfiles.getSessionProfile(userId, tenantId, sessionId);
      if (!profile) throw new Error('PROFILE_REQUIRED');
      const facts = await mergeResumeFacts(resumes, userId, tenantId,
        (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId)).map((fact) => ({ key: fact.key, value: fact.value, verified: Boolean(fact.verified) })));
      const approved = (await persistence.listApprovedSessionMaterials(sessionId, userId, tenantId))
        .filter((material) => material.profileId === profile.profileId && material.profileVersion === profile.version);
      const coverLetter = approved.find((material) => material.type === 'COVER_LETTER')?.content;
      // Approved screening answers fill the matching question, as in the extension. The newest approval wins per question.
      const known = new Set(facts.map((fact) => fact.key.toLowerCase()));
      for (const answer of approved.filter((material) => material.type === 'SCREENING_ANSWERS').flatMap((material) => parseScreeningContent(material.content))) {
        if (known.has(answer.key)) continue;
        known.add(answer.key);
        facts.push({ ...answer, verified: true });
      }
      // A CV and cover letter tailored to this job from the user's own resume and profile (rules choose, AI may reword, nothing invented;
      // docs/features/tailored-applications.md). A cover letter the user approved for this job wins. Without a usable
      // resume, the profile's uploaded CV file is attached as it is (it must have passed the malware scan).
      const tailored = tailor ? await tailoredMaterials({ resumes, cvReader, reword }, {
        userId, tenantId, job: (await sessions.getSession(sessionId, userId, tenantId))?.job, facts, cvDocumentId: profile.cvDocuments[0]?.id ?? null,
      }).catch(() => null) : null;
      const cv = tailored ? tailoredCvFile(tailored.cv)
        : profile.cvDocuments[0] ? await cvStorage.copyForUpload(userId, tenantId, profile.cvDocuments[0].id) : null;
      const answers = await applicationAnswers.forPlanning(userId, tenantId);
      const draftAnswers = draftModel ? await createOpenQuestionDrafter({ config: draftModel, candidateProfiles, sessions, resumes, persistence },
        { sessionId, userId, tenantId, profile: { profileId: profile.profileId, version: profile.version } }) : undefined;
      return { facts, materials: { coverLetter: coverLetter ?? tailored?.coverLetter, resumePath: cv?.path }, answers, cleanup: cv?.cleanup, draftAnswers,
        chooseStep: await stepChooserFor(store, (id) => ownKeyConfig(store, ownAiKeys, id), userId, tenantId) };
    },
  });
  return { service, resumes, applicationAnswers, candidateProfiles, executionSettings };
}

/** Test-only in-memory form, so integration tests never launch a browser. */
function fixturePrefillSession(): BrowserSession {
  const fields = [
    { ref: '0', label: 'Full name', kind: 'text' as const, required: true, currentValue: '' },
    { ref: '1', label: 'Email', kind: 'email' as const, required: true, currentValue: '' },
    { ref: '2', label: 'Do you require visa sponsorship?', kind: 'text' as const, required: true, currentValue: '' },
  ];
  const values = new Map<string, string>();
  return {
    open: async (url) => ({ finalUrl: url }), detectChallenge: async () => 'NONE', listFields: async () => fields,
    fill: async (ref, value) => { values.set(ref, value); }, selectOption: async (ref, value) => { values.set(ref, value); },
    upload: async (ref, path) => { values.set(ref, path); }, readValue: async (ref) => values.get(ref) ?? '',
    screenshot: async () => new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')),
    close: async () => undefined,
  };
}
