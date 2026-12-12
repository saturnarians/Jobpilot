import { ATS_PORTALS } from '../../browser-prefill/src/ats-portals.ts';

export type AdapterState = 'SUPPORTED' | 'DEGRADED' | 'USER_GUIDED_ONLY' | 'DISABLED';
export interface ApplicationAdapter {
  id: string;
  displayName: string;
  state: AdapterState;
  authorizationUrl?: string;
  limitations: string[];
  successSignals: string[];
  /** GUIDE: send the user to the employer form. PREFILL_REHEARSAL: fill a server-side copy for review, never submit. */
  capabilities: ReadonlyArray<'GUIDE' | 'PREFILL_REHEARSAL'>;
  supportsSubmit: false;
}

const rehearsalLimits = [
  'Fills a server-side copy of the public form for review; it never submits.',
  'Pauses on sign-in walls and verification checks instead of solving them.',
  'Sensitive questions, declarations and unconfirmed facts are left for the user.',
];

/**
 * Safe registry: no adapter is authorized to submit automatically. Prefill rehearsal adapters are
 * DISABLED here and only enabled per deployment through JOBPILOT_PREFILL_ADAPTERS, pending the
 * per-portal authorization review required by ADR-0001 and docs/automation-safety.md §9.
 */
export const applicationAdapters: readonly ApplicationAdapter[] = Object.freeze([
  { id: 'manual-web', displayName: 'User-guided application', state: 'USER_GUIDED_ONLY', capabilities: ['GUIDE'], limitations: ['User opens the employer site and completes every field.', 'No credential sharing, stealth, CAPTCHA bypass, or automated submission.'], successSignals: ['User confirms the employer displayed a submission receipt or confirmation email.'], supportsSubmit: false },
  { id: 'greenhouse-rehearsal', displayName: 'Greenhouse prefill rehearsal', state: 'DISABLED', capabilities: ['PREFILL_REHEARSAL'], limitations: rehearsalLimits, successSignals: ['None: a rehearsal is never a submission.'], supportsSubmit: false },
  { id: 'lever-rehearsal', displayName: 'Lever prefill rehearsal', state: 'DISABLED', capabilities: ['PREFILL_REHEARSAL'], limitations: rehearsalLimits, successSignals: ['None: a rehearsal is never a submission.'], supportsSubmit: false },
  { id: 'ashby-rehearsal', displayName: 'Ashby prefill rehearsal', state: 'DISABLED', capabilities: ['PREFILL_REHEARSAL'],
    limitations: [...rehearsalLimits, 'Yes/no button questions and the resume-parsing upload are left for the user.'], successSignals: ['None: a rehearsal is never a submission.'], supportsSubmit: false },
  // One DISABLED entry per portal in ats-portals.ts (Workable, SmartRecruiters, Recruitee, Teamtailor, BambooHR, Breezy, JazzHR, Personio, Jobvite).
  ...ATS_PORTALS.filter((portal) => !['greenhouse-rehearsal', 'lever-rehearsal', 'ashby-rehearsal'].includes(portal.id)).map((portal): ApplicationAdapter => ({
    id: portal.id, displayName: `${portal.name} prefill rehearsal`, state: 'DISABLED', capabilities: ['PREFILL_REHEARSAL'],
    limitations: [...rehearsalLimits, `${portal.name} may show a verification check or a sign-in step; the run then hands over to the user.`,
      portal.evidence === 'observed' ? 'Form URL shape taken from public postings; check it on a live posting before enabling submit.' : 'Form URL shape documented by the vendor.'],
    successSignals: ['None: a rehearsal is never a submission.'], supportsSubmit: false })),
  { id: 'generic-rehearsal', displayName: 'Any public form (AI-assisted rehearsal)', state: 'DISABLED', capabilities: ['PREFILL_REHEARSAL'],
    limitations: [...rehearsalLimits, 'Public HTTPS pages only, re-checked after redirects; LinkedIn, Indeed, Glassdoor, Workday, iCIMS, Taleo and SuccessFactors are never filled.',
      'Never submits on its own. With generic-rehearsal in the submit list, a user may approve one reviewed single-page form (ADR-0003); an unrecognised confirmation is reported as not confirmed.'],
    successSignals: ['None: a rehearsal is never a submission.'], supportsSubmit: false },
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
