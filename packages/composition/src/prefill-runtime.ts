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

export type FillFact = { key: string; value: string; verified: boolean };

/** Confirmed facts first; resume fields fill keys the facts don't cover (the resume is the user's own statement). */
export async function mergeResumeFacts(resumes: ResumeService, userId: string, tenantId: string, facts: FillFact[]): Promise<FillFact[]> {
  const resume = (await resumes.get(userId, tenantId))?.resume;
  const known = new Set(facts.map((fact) => fact.key.trim().toLowerCase()));
  return [...facts, ...(resume ? resumeFillFields(resume).filter((field) => !known.has(field.key)).map((field) => ({ ...field, verified: true })) : [])];
}

export function createPrefillRuntime(store: DatabasePort, env: Record<string, string | undefined> = process.env) {
  const persistence = new ApiPersistence(store);
  const candidateProfiles = new CandidateProfileService(store);
  const executionSettings = new ExecutionSettingsService(store);
  const cvStorage = new CvStorageService(store);
  const applicationAnswers = new ApplicationAnswersService(store, SecretBox.fromEnv(env));
  const resumes = new ResumeService(store);
  const useFixture = env.NODE_ENV === 'test' && env.JOBPILOT_TEST_PREFILL_FIXTURE === '1';
  const service = new PrefillRehearsalService(store, {
    enabledAdapters: () => enabledPrefillAdapters(env),
    // Autopilot (saved answers, sensitive defaults, submit): every flag is off unless set; see docs/features/autopilot.md.
    autopilot: () => autopilotFlagsFromEnv(env),
    // Each user opts in to automatic submission by choosing the Autonomous execution mode.
    userAllowsSubmit: async (userId, tenantId) => (await executionSettings.getPreference(userId, tenantId)).mode === 'AUTONOMOUS',
    // Dev only: in a visible browser, wait for the developer to solve a verification check themselves.
    humanChallengeWaitMs: env.NODE_ENV !== 'production' && env.JOBPILOT_PREFILL_HEADFUL === 'true'
      ? Math.max(0, Math.min(600_000, Number(env.JOBPILOT_PREFILL_HUMAN_WAIT_MS ?? 180_000) || 0)) : 0,
    openSession: useFixture ? async () => fixturePrefillSession() : () => openStagehandSession(stagehandOptionsFromEnv(env)),
    aiLookupLimit: Math.max(0, Math.min(10, Number(env.JOBPILOT_PREFILL_AI_LOOKUPS ?? 0) || 0)),
    // Same inputs as the extension's fill-data: confirmed facts, resume fields and drafts approved for the pinned profile version.
    loadInputs: async ({ sessionId, userId, tenantId }) => {
      const profile = await candidateProfiles.getSessionProfile(userId, tenantId, sessionId);
      if (!profile) throw new Error('PROFILE_REQUIRED');
      const facts = await mergeResumeFacts(resumes, userId, tenantId,
        (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId)).map((fact) => ({ key: fact.key, value: fact.value, verified: Boolean(fact.verified) })));
      const coverLetter = (await persistence.listApprovedSessionMaterials(sessionId, userId, tenantId))
        .find((material) => material.type === 'COVER_LETTER' && material.profileId === profile.profileId && material.profileVersion === profile.version)?.content;
      // The profile's own CV file is uploaded, never generated highlights; it must have passed the malware scan.
      const cv = profile.cvDocuments[0] ? await cvStorage.copyForUpload(userId, tenantId, profile.cvDocuments[0].id) : null;
      const answers = await applicationAnswers.forPlanning(userId, tenantId);
      return { facts, materials: { coverLetter, resumePath: cv?.path }, answers, cleanup: cv?.cleanup };
    },
  });
  return { service, resumes, applicationAnswers, candidateProfiles };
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
