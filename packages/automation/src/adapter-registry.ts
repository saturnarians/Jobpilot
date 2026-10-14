export type AdapterState = 'SUPPORTED' | 'DEGRADED' | 'USER_GUIDED_ONLY' | 'DISABLED';
export interface ApplicationAdapter {
  id: string;
  displayName: string;
  state: AdapterState;
  authorizationUrl?: string;
  limitations: string[];
  successSignals: string[];
  supportsSubmit: false;
}

/** Safe initial registry: no ATS adapter is authorized to submit automatically. */
export const applicationAdapters: readonly ApplicationAdapter[] = Object.freeze([
  { id: 'manual-web', displayName: 'User-guided application', state: 'USER_GUIDED_ONLY', limitations: ['User opens the employer site and completes every field.', 'No credential sharing, stealth, CAPTCHA bypass, or automated submission.'], successSignals: ['User confirms the employer displayed a submission receipt or confirmation email.'], supportsSubmit: false },
]);

export interface PreparationConsent { userId: string; jobId: string; consentedAt: string; scope: 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE' }
export function validatePreparationConsent(value: PreparationConsent | null | undefined, userId: string, jobId: string): boolean {
  if (!value || value.userId !== userId || value.jobId !== jobId || value.scope !== 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE') return false;
  const time = Date.parse(value.consentedAt);
  return Number.isFinite(time) && time <= Date.now() && Date.now() - time < 30 * 60_000;
}

export type SubmissionOutcome = 'CONFIRMED_SUBMITTED' | 'CONFIRMED_NOT_SUBMITTED' | 'UNKNOWN';
export function reconcileSubmission(outcome: SubmissionOutcome): 'SUBMITTED' | 'FAILED' | 'SUBMISSION_UNKNOWN' {
  if (outcome === 'CONFIRMED_SUBMITTED') return 'SUBMITTED';
  if (outcome === 'CONFIRMED_NOT_SUBMITTED') return 'FAILED';
  return 'SUBMISSION_UNKNOWN';
}
